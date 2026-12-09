// Order-book readings for the Liquidation Hunter: microprice, multi-level imbalance and spread.
// Pure functions plus two small parsers for free public books (Alpaca crypto, Coinbase). Read-only market data.

export interface Level {
  p: number;
  s: number;
}

export interface Book {
  bids: Level[]; // best (highest) first
  asks: Level[]; // best (lowest) first
  t: number;
  source: string;
}

export const mid = (b: Book): number => (b.bids[0]!.p + b.asks[0]!.p) / 2;

/** Usable book: both sides present, positive prices, not crossed. */
export function bookOk(b: Book | null | undefined): b is Book {
  return !!b && b.bids.length > 0 && b.asks.length > 0 && b.bids[0]!.p > 0 && b.asks[0]!.p > b.bids[0]!.p;
}

/**
 * Microprice, from the post: P_micro = (P_ask * V_bid + P_bid * V_ask) / (V_bid + V_ask).
 * A thick bid pulls it toward the ask (buyers waiting), a thick ask pulls it toward the bid.
 */
export function microprice(b: Book): number {
  const bid = b.bids[0]!;
  const ask = b.asks[0]!;
  const v = bid.s + ask.s;
  return v > 0 ? (ask.p * bid.s + bid.p * ask.s) / v : mid(b);
}

/** Microprice minus mid, in basis points of mid (positive = buyers lean in). */
export function microOffsetBps(b: Book): number {
  const m = mid(b);
  return ((microprice(b) - m) / m) * 1e4;
}

export function spreadBps(b: Book): number {
  return ((b.asks[0]!.p - b.bids[0]!.p) / mid(b)) * 1e4;
}

/**
 * Improvement over the top-of-book microprice: dollar-weighted imbalance across the first `levels` levels,
 * nearer levels counting more (weight decay^k). +1 = all bids, -1 = all asks.
 * One spoofed order at the top moves this much less than it moves the microprice.
 */
export function imbalance(b: Book, levels = 5, decay = 0.6): number {
  let bid = 0;
  let ask = 0;
  for (let k = 0; k < levels; k++) {
    const w = Math.pow(decay, k);
    const bl = b.bids[k];
    const al = b.asks[k];
    if (bl) bid += w * bl.p * bl.s;
    if (al) ask += w * al.p * al.s;
  }
  const tot = bid + ask;
  return tot > 0 ? (bid - ask) / tot : 0;
}

const lv = (p: unknown, s: unknown): Level => ({ p: Number(p), s: Number(s) });
const clean = (xs: Level[], desc: boolean): Level[] =>
  xs.filter((x) => x.p > 0 && x.s > 0).sort((a, b) => (desc ? b.p - a.p : a.p - b.p));

/** Alpaca: GET data.alpaca.markets/v1beta3/crypto/us/latest/orderbooks?symbols=BTC/USD,... */
export function parseAlpacaBooks(json: unknown, now: number): Record<string, Book> {
  const out: Record<string, Book> = {};
  const obs = (json as { orderbooks?: Record<string, { a?: { p: unknown; s: unknown }[]; b?: { p: unknown; s: unknown }[]; t?: string }> })?.orderbooks;
  if (!obs || typeof obs !== "object") return out;
  for (const [sym, ob] of Object.entries(obs)) {
    const t = ob.t ? Date.parse(ob.t) : now;
    out[sym] = { bids: clean((ob.b ?? []).map((x) => lv(x.p, x.s)), true), asks: clean((ob.a ?? []).map((x) => lv(x.p, x.s)), false), t: Number.isFinite(t) ? t : now, source: "Alpaca" };
  }
  return out;
}

/** Coinbase: GET api.exchange.coinbase.com/products/BTC-USD/book?level=2 */
export function parseCoinbaseBook(json: unknown, now: number): Book | null {
  const j = json as { bids?: unknown[][]; asks?: unknown[][] };
  if (!Array.isArray(j?.bids) || !Array.isArray(j?.asks)) return null;
  return { bids: clean(j.bids.map((x) => lv(x[0], x[1])), true), asks: clean(j.asks.map((x) => lv(x[0], x[1])), false), t: now, source: "Coinbase" };
}
