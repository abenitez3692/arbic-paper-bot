// Free public liquidation feed for the Liquidation Hunter. Read-only market data: no account, no keys, no orders.
//
// Source: Kraken Futures' public trade feed (wss://futures.kraken.com/ws/v1, feed "trade"). Each trade carries a
// "type", and "liquidation" marks a forced close (Kraken docs, futures-websocket/trade, read Dec 9, 2026).
// Why Kraken: it is run by a US company, its public data needs no account, and it labels liquidations directly.
// Left out on purpose:
//   - Binance and Bybit: both bar US users, and Binance's futures data answers US addresses with HTTP 451.
//   - OKX: its global site is for non-US users; OKX US (app.okx.com) is a separate service.
// Note: Kraken says this older futures socket keeps working until March 1, 2027, then moves to its unified socket.
// Kraken is a smaller futures venue, so it sees fewer liquidations than the biggest exchanges. The strategy is
// measured on what this feed actually shows; nothing here claims it sees the whole market.

export type LiqSide = "long" | "short";

export interface LiqEvent {
  /** Epoch milliseconds. */
  t: number;
  venue: string;
  coin: string;
  /** Which positions were force-closed: "long" (forced selling, pushes price down) or "short" (forced buying, pushes up). */
  liq: LiqSide;
  usd: number;
  id: string;
}

export const KRAKEN_WS = "wss://futures.kraken.com/ws/v1";

/** Kraken Futures perpetuals (multi-collateral, quantity in coins) and the coin each one is. */
export const KRAKEN_PRODUCTS: Record<string, string> = {
  PF_XBTUSD: "BTC",
  PF_ETHUSD: "ETH",
  PF_SOLUSD: "SOL",
  PF_XRPUSD: "XRP",
  PF_DOGEUSD: "DOGE",
};

interface KrakenTrade {
  uid?: string;
  side?: string;
  type?: string;
  time?: number;
  qty?: number;
  price?: number;
  product_id?: string;
}

function krakenOne(tr: KrakenTrade, productId: string | undefined): LiqEvent | null {
  if (tr.type !== "liquidation") return null;
  const coin = KRAKEN_PRODUCTS[productId ?? tr.product_id ?? ""];
  const qty = Number(tr.qty);
  const price = Number(tr.price);
  const t = Number(tr.time);
  if (!coin || !(qty > 0) || !(price > 0) || !(t > 0)) return null;
  // "side" is the taker side. A liquidation is the taker: a forced SELL closes a long, a forced BUY closes a short.
  const liq: LiqSide | null = tr.side === "sell" ? "long" : tr.side === "buy" ? "short" : null;
  if (!liq) return null;
  return { t, venue: "Kraken", coin, liq, usd: qty * price, id: `k:${tr.uid ?? `${t}-${qty}-${price}`}` };
}

/** Liquidations in one Kraken Futures websocket message (a live trade or the snapshot sent on subscribe). */
export function parseKraken(msg: unknown): LiqEvent[] {
  const m = msg as { feed?: string; product_id?: string; trades?: KrakenTrade[] } & KrakenTrade;
  if (!m || typeof m !== "object") return [];
  if (m.feed === "trade") {
    const e = krakenOne(m, m.product_id);
    return e ? [e] : [];
  }
  if (m.feed === "trade_snapshot" && Array.isArray(m.trades)) {
    return m.trades.map((tr) => krakenOne(tr, m.product_id)).filter((e): e is LiqEvent => e != null);
  }
  return [];
}

export interface FeedStatus {
  venue: string;
  ok: boolean;
  connectedAt: number;
  lastMessageAt: number;
  liquidations: number;
  note: string;
}

/** Keeps one Kraken Futures socket open: subscribes, watches for silence, reconnects with backoff, drops duplicates. */
export class KrakenLiqFeed {
  readonly status: FeedStatus = { venue: "Kraken Futures", ok: false, connectedAt: 0, lastMessageAt: 0, liquidations: 0, note: "not started" };
  private ws: WebSocket | null = null;
  private backoff = 2000;
  private watchdog: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly seen = new Set<string>();
  private readonly onEvent: (e: LiqEvent) => void;
  constructor(onEvent: (e: LiqEvent) => void) {
    this.onEvent = onEvent;
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchdog = setInterval(() => {
      // Kraken streams trades all day on these products; 90 seconds of silence means the socket is stuck.
      if (this.ws && this.status.lastMessageAt && Date.now() - this.status.lastMessageAt > 90_000) {
        this.status.note = "no messages for 90 seconds, reconnecting";
        try {
          this.ws.close();
        } catch {
          /* already closed */
        }
      }
    }, 30_000);
    this.watchdog.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }

  private remember(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }

  private connect(): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(KRAKEN_WS);
    } catch (e) {
      this.status.ok = false;
      this.status.note = `could not open: ${e instanceof Error ? e.message : String(e)}`;
      this.retry();
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.backoff = 2000;
      this.status.ok = true;
      this.status.connectedAt = Date.now();
      this.status.lastMessageAt = Date.now();
      this.status.note = "connected";
      // One subscribe per product, so one unknown product can't stop the others.
      for (const pid of Object.keys(KRAKEN_PRODUCTS)) ws.send(JSON.stringify({ event: "subscribe", feed: "trade", product_ids: [pid] }));
      ws.send(JSON.stringify({ event: "subscribe", feed: "heartbeat" }));
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      this.status.lastMessageAt = Date.now();
      let msg: unknown;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const m = msg as { event?: string; message?: string };
      if (m.event === "error" || m.event === "alert") this.status.note = `Kraken said: ${String(m.message ?? m.event).slice(0, 120)}`;
      for (const e of parseKraken(msg)) {
        if (!this.remember(e.id)) continue;
        this.status.liquidations += 1;
        this.onEvent(e);
      }
    });
    const closed = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.status.ok = false;
      if (!this.status.note.startsWith("Kraken said")) this.status.note = "disconnected, reconnecting";
      this.retry();
    };
    ws.addEventListener("close", closed);
    ws.addEventListener("error", () => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else closed();
    });
  }

  private retry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, this.backoff);
    this.retryTimer.unref?.();
    this.backoff = Math.min(this.backoff * 2, 120_000);
  }
}
