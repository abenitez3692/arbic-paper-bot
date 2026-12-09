// Read-only public market data. No API keys, no accounts, no order endpoints.
// (The optional Alpaca practice-account copy lives in alpaca.ts and talks only to Alpaca's paper host.)
//   Crypto:  Coinbase Exchange public candles   (api.exchange.coinbase.com, real time)
//   Stocks:  Yahoo Finance public chart data    (query1/query2.finance.yahoo.com)
//   Options: Cboe delayed quotes, 15-min delayed (cdn.cboe.com)
import type { Candle } from "./types.ts";

const UA = "Mozilla/5.0 (compatible; paper-trader/1.0)";

export class FeedError extends Error {
  source: string;
  constructor(source: string, message: string) {
    super(`${source}: ${message}`);
    this.source = source;
  }
}

async function getJson(url: string, source: string, timeoutMs = 12_000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: ctrl.signal });
    if (!res.ok) throw new FeedError(source, `HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    if (e instanceof FeedError) throw e;
    throw new FeedError(source, e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- Crypto (Coinbase Exchange) ----------
// Coinbase's free public API answers HTTP 429 when asked too fast. Three things keep the bot under it:
//   1. one shared queue paces every Coinbase request (about 4 a second), live checks ahead of backtests;
//   2. a 429 or a 5xx waits and retries (1s, 2s, 4s, 8s) and slows the whole queue down meanwhile;
//   3. candles are cached per coin and bar size, so a 1-minute check fetches only the newest few bars
//      once per coin instead of re-downloading three days of history for every account.

const CB_GAP_MS = 250;
const CB_MAX_BARS = 50_000;
let cbNext = 0;
let cbPumping = false;
const cbQueues: [Array<() => void>, Array<() => void>] = [[], []];

function cbSlot(high: boolean): Promise<void> {
  return new Promise((resolve) => {
    cbQueues[high ? 0 : 1].push(resolve);
    void cbPump();
  });
}

async function cbPump(): Promise<void> {
  if (cbPumping) return;
  cbPumping = true;
  try {
    for (;;) {
      const next = cbQueues[0].shift() ?? cbQueues[1].shift();
      if (!next) break;
      const wait = cbNext - Date.now();
      if (wait > 0) await sleep(wait);
      cbNext = Date.now() + CB_GAP_MS;
      next();
    }
  } finally {
    cbPumping = false;
  }
}

async function coinbaseGet(url: string, high: boolean): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    await cbSlot(high);
    try {
      return await getJson(url, "coinbase");
    } catch (e) {
      const transient = e instanceof FeedError && /HTTP (429|5\d\d)/.test(e.message);
      if (!transient || attempt >= 4) throw e;
      cbNext = Math.max(cbNext, Date.now() + 1000 * 2 ** attempt);
    }
  }
}

async function coinbaseRange(product: string, granularitySec: number, fromMs: number, toMs: number, high: boolean, into: Map<number, Candle>): Promise<void> {
  const step = granularitySec * 1000 * 300;
  for (let start = fromMs; start < toMs; start += step) {
    const end = Math.min(start + step, toMs);
    const url =
      `https://api.exchange.coinbase.com/products/${encodeURIComponent(product)}/candles` +
      `?granularity=${granularitySec}&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}`;
    const raw = await coinbaseGet(url, high);
    if (!Array.isArray(raw)) throw new FeedError("coinbase", `unexpected response for ${product}`);
    for (const row of raw) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [time, low, high_, open, close, volume] = row.map(Number) as [number, number, number, number, number, number];
      if (![time, low, high_, open, close, volume].every(Number.isFinite)) continue;
      into.set(time * 1000, { t: time * 1000, o: open, h: high_, l: low, c: close, v: volume });
    }
  }
}

interface CbCache {
  from: number;
  to: number;
  bars: Map<number, Candle>;
  lock: Promise<unknown>;
}
const cbCache = new Map<string, CbCache>();

async function cbFill(c: CbCache, product: string, granularitySec: number, fromMs: number, toMs: number): Promise<Candle[]> {
  const g = granularitySec * 1000;
  const high = toMs > Date.now() - 15 * 60_000;
  if (c.bars.size === 0 || !Number.isFinite(c.from)) {
    await coinbaseRange(product, granularitySec, fromMs, toMs, high, c.bars);
    c.from = fromMs;
    c.to = toMs;
  } else {
    if (fromMs < c.from) {
      await coinbaseRange(product, granularitySec, fromMs, c.from, false, c.bars);
      c.from = fromMs;
    }
    if (toMs > c.to) {
      // Re-read the last few bars too: the newest one was still forming last time.
      await coinbaseRange(product, granularitySec, Math.max(c.from, c.to - 3 * g), toMs, high, c.bars);
      c.to = toMs;
    }
  }
  const out = [...c.bars.values()].filter((b) => b.t >= fromMs && b.t < toMs).sort((a, b) => a.t - b.t);
  if (c.bars.size > CB_MAX_BARS) {
    const keys = [...c.bars.keys()].sort((a, b) => a - b);
    for (const k of keys.slice(0, c.bars.size - CB_MAX_BARS)) c.bars.delete(k);
    c.from = keys[keys.length - CB_MAX_BARS] ?? c.to;
  }
  return out;
}

/** Coinbase granularities allowed: 60, 300, 900, 3600, 21600, 86400 seconds. Max 300 candles per request. */
export async function coinbaseCandles(product: string, granularitySec: number, fromMs: number, toMs: number): Promise<Candle[]> {
  const key = `${product}|${granularitySec}`;
  let c = cbCache.get(key);
  if (!c) {
    c = { from: Infinity, to: -Infinity, bars: new Map(), lock: Promise.resolve() };
    cbCache.set(key, c);
  }
  const entry = c;
  const run = entry.lock.then(() => cbFill(entry, product, granularitySec, fromMs, toMs));
  entry.lock = run.catch(() => undefined);
  return run;
}

/** For tests: forget cached candles and queue timing. */
export function resetCoinbaseCache(): void {
  cbCache.clear();
  cbNext = 0;
}

// ---------- Stocks (Yahoo Finance chart) ----------

interface YahooChart {
  chart?: {
    result?: {
      timestamp?: number[];
      indicators?: { quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[] };
    }[];
    error?: { description?: string } | null;
  };
}

/** interval: "5m" (up to 60 days back) or "1d". */
export async function yahooCandles(symbol: string, interval: "1m" | "5m" | "1d", range: string, extendedHours = false): Promise<Candle[]> {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=${extendedHours}`;
  let raw: YahooChart | null = null;
  let lastErr: unknown = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      raw = (await getJson(`https://${host}${path}`, "yahoo")) as YahooChart;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!raw) throw lastErr instanceof Error ? lastErr : new FeedError("yahoo", String(lastErr));
  const r = raw.chart?.result?.[0];
  if (!r) throw new FeedError("yahoo", raw.chart?.error?.description ?? `no data for ${symbol}`);
  const ts = r.timestamp ?? [];
  const q = r.indicators?.quote?.[0] ?? {};
  const out: Candle[] = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    out.push({ t: ts[i]! * 1000, o, h, l, c, v: v ?? 0 });
  }
  return out;
}

/** Latest regular-session trade price for a stock (Yahoo chart metadata). */
export async function yahooQuote(symbol: string): Promise<{ price: number; time: number }> {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=false`;
  let lastErr: unknown = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const raw = (await getJson(`https://${host}${path}`, "yahoo", 8_000)) as { chart?: { result?: { meta?: { regularMarketPrice?: number; regularMarketTime?: number } }[] } };
      const meta = raw.chart?.result?.[0]?.meta;
      const price = Number(meta?.regularMarketPrice);
      if (!(price > 0)) throw new FeedError("yahoo", `no live price for ${symbol}`);
      return { price, time: Number(meta?.regularMarketTime ?? 0) * 1000 };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new FeedError("yahoo", String(lastErr));
}

// ---------- Options (Cboe delayed quotes) ----------

export interface OptionQuote {
  occ: string;
  type: "call" | "put";
  strike: number;
  expiry: string;
  bid: number;
  ask: number;
  iv: number;
  delta: number;
  openInterest: number;
  volume: number;
}

export interface OptionChain {
  underlying: string;
  underlyingPrice: number;
  asOf: number;
  quotes: OptionQuote[];
}

/** Parses an OCC symbol such as F261218C00012000 -> expiry 2026-12-18, call, strike 12. */
export function parseOcc(occ: string): { root: string; expiry: string; type: "call" | "put"; strike: number } | null {
  const m = /^([A-Z.]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(occ.trim());
  if (!m) return null;
  const [, root, yy, mm, dd, cp, strike] = m as unknown as [string, string, string, string, string, string, string];
  return { root, expiry: `20${yy}-${mm}-${dd}`, type: cp === "C" ? "call" : "put", strike: Number(strike) / 1000 };
}

export async function cboeChain(symbol: string): Promise<OptionChain> {
  const raw = (await getJson(`https://cdn.cboe.com/api/global/delayed_quotes/options/${encodeURIComponent(symbol)}.json`, "cboe")) as {
    data?: { current_price?: number; close?: number; options?: Record<string, unknown>[] };
  };
  const data = raw.data;
  if (!data || !Array.isArray(data.options)) throw new FeedError("cboe", `no option chain for ${symbol}`);
  const quotes: OptionQuote[] = [];
  for (const o of data.options) {
    const occ = String(o.option ?? "");
    const p = parseOcc(occ);
    if (!p) continue;
    const bid = Number(o.bid), ask = Number(o.ask);
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask <= 0) continue;
    quotes.push({
      occ,
      type: p.type,
      strike: p.strike,
      expiry: p.expiry,
      bid,
      ask,
      iv: Number(o.iv) || 0,
      delta: Number(o.delta) || 0,
      openInterest: Number(o.open_interest) || 0,
      volume: Number(o.volume) || 0,
    });
  }
  const price = Number(data.current_price ?? data.close);
  if (!Number.isFinite(price)) throw new FeedError("cboe", `no underlying price for ${symbol}`);
  // Cboe's own timestamp is local exchange time without a zone; we record when we read it. Quotes are ~15 minutes delayed.
  return { underlying: symbol, underlyingPrice: price, asOf: Date.now(), quotes };
}

/** One Coinbase public JSON request through the same paced queue (live requests keep priority). */
export const coinbaseJSON = (url: string): Promise<unknown> => coinbaseGet(url, false);
