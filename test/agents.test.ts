import { test } from "node:test";
import assert from "node:assert/strict";
import { coinsIn, toneOf, parseRss, newsVerdict, type Intel } from "../src/agents.ts";

test("news agent finds the coins a headline is about", () => {
  assert.deepEqual(coinsIn("Bitcoin tops $100K as Ether lags"), ["BTC-USD", "ETH-USD"]);
  assert.deepEqual(coinsIn("Bitcoin Cash jumps 12%"), ["BCH-USD"]);
  assert.deepEqual(coinsIn("Linkedin post about markets"), []);
});

test("news agent reads tone and flags severe headlines", () => {
  assert.equal(toneOf("Solana rallies to record high").tone, "good");
  assert.equal(toneOf("XRP slides after lawsuit news").tone, "bad");
  assert.equal(toneOf("DeFi protocol on Avalanche hacked for $20M").severe, true);
});

test("news agent parses RSS and blocks longs only on a severe headline", () => {
  const xml = `<rss><channel><item><title><![CDATA[Uniswap exploit drains $5M]]></title><pubDate>Sat, 05 Dec 2026 14:00:00 GMT</pubDate></item></channel></rss>`;
  const hs = parseRss(xml, "Test");
  assert.equal(hs.length, 1);
  const now = Date.parse("Sat, 05 Dec 2026 15:00:00 GMT");
  const intel: Intel = { at: now, fearGreed: { value: 30, label: "Fear" }, headlines: hs, notes: [] };
  assert.equal(newsVerdict(intel, "UNI-USD", "long", now).block, "newsAgainst");
  assert.equal(newsVerdict(intel, "UNI-USD", "short", now).block, null);
  assert.equal(newsVerdict(intel, "BTC-USD", "long", now).block, null);
  assert.equal(newsVerdict(null, "BTC-USD", "long", now).block, null, "backtests have no news and are never blocked by it");
});
