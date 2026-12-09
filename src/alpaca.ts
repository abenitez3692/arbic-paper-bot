// Alpaca PRACTICE (paper) account mirror.
//
// When the simulator opens or closes a trade, the same trade is sent to Albert's free Alpaca paper account,
// so its real fills, real order handling and real fees can be compared with the simulator's numbers.
//
// Paper money only. Three locks keep any real order impossible:
//   1. The only trading address in this file is Alpaca's paper host. It is a constant, not a setting.
//   2. Keys are refused unless the key ID starts with "PK" (Alpaca paper keys; live keys start with "AK").
//   3. Before any order, the account itself must report a paper account number (starts with "PA").
// Live keys would also simply fail here: Alpaca only accepts them on its live host, which this code never calls.
import type { AccountState, BotState, Position } from "./types.ts";
import { inRegularSession } from "./time.ts";

export const PAPER_HOST = "https://paper-api.alpaca.markets";
export const KEY_ID_VAR = "ALPACA_PAPER_KEY_ID";
export const SECRET_VAR = "ALPACA_PAPER_SECRET_KEY";
const MAX_ORDERS_KEPT = 200;
const MAX_ERRORS_KEPT = 20;

export interface MirrorOrder {
  id: string; // Alpaca order id
  clientId: string;
  account: string; // simulator account id
  positionId: string;
  symbol: string; // Alpaca symbol (BTC/USD, TSLA)
  side: "buy" | "sell";
  notional: number | null;
  qty: number | null;
  simPrice: number; // the simulator's price for the same trade
  at: number;
  status: string;
  filledQty: number;
  fillPrice: number | null;
  note?: string;
}

export interface MirrorLink {
  account: string;
  positionId: string;
  symbol: string;
  market: "crypto" | "stock";
  buyOrderId: string;
  /** Quantity Alpaca actually filled (updated as fills come in), minus anything already sold. */
  heldQty: number;
}

export interface AlpacaState {
  connected: boolean;
  checkedAt: number;
  note: string;
  account: { number: string; equity: number; cash: number; buyingPower: number; status: string } | null;
  links: Record<string, MirrorLink>;
  orders: MirrorOrder[];
  skipped: { at: number; account: string; symbol: string; why: string }[];
  errors: { at: number; message: string }[];
}

type Env = (name: string) => string | undefined;

function readEnv(name: string): string | undefined {
  const g = globalThis as { Netlify?: { env?: { get(n: string): string | undefined } } };
  try {
    const v = g.Netlify?.env?.get(name);
    if (v) return v;
  } catch {
    /* not on Netlify */
  }
  return typeof process !== "undefined" ? process.env?.[name] : undefined;
}

export type Keys = { ok: true; keyId: string; secret: string } | { ok: false; why: string };

export function alpacaKeys(env: Env = readEnv): Keys {
  const keyId = env(KEY_ID_VAR)?.trim() ?? "";
  const secret = env(SECRET_VAR)?.trim() ?? "";
  if (!keyId || !secret) return { ok: false, why: "No Alpaca practice keys yet. The simulator keeps running on its own." };
  if (!keyId.startsWith("PK")) return { ok: false, why: "Refused: that key is not an Alpaca paper (practice) key. Paper key IDs start with PK. Nothing was sent." };
  return { ok: true, keyId, secret };
}

/** Coinbase-style BTC-USD becomes Alpaca's BTC/USD; stock symbols stay the same. */
export const alpacaSymbol = (p: { symbol: string; market: string }): string => (p.market === "crypto" ? p.symbol.replace("-", "/") : p.symbol);

export function emptyAlpaca(): AlpacaState {
  return { connected: false, checkedAt: 0, note: "", account: null, links: {}, orders: [], skipped: [], errors: [] };
}

class Client {
  private keyId: string;
  private secret: string;
  constructor(keyId: string, secret: string) {
    this.keyId = keyId;
    this.secret = secret;
  }
  async call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const res = await fetch(PAPER_HOST + path, {
        method,
        headers: { "APCA-API-KEY-ID": this.keyId, "APCA-API-SECRET-KEY": this.secret, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`Alpaca ${method} ${path.split("?")[0]}: HTTP ${res.status} ${text.slice(0, 160)}`);
      return (text ? JSON.parse(text) : null) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What each account held before this check, so the mirror can see what the simulator opened, cut or closed. */
export type Snapshot = Record<string, { account: string; positionId: string; symbol: string; market: string; side: string; qty: number }>;

const keyOf = (account: string, p: Position) => `${account}:${p.id}`;

export function snapshotPositions(live: Record<string, AccountState>): Snapshot {
  const s: Snapshot = {};
  for (const [account, a] of Object.entries(live))
    for (const p of a.positions) s[keyOf(account, p)] = { account, positionId: p.id, symbol: p.symbol, market: p.market, side: p.side, qty: p.qty };
  return s;
}

export interface Change {
  kind: "open" | "close" | "reduce";
  key: string;
  account: string;
  position: { id: string; symbol: string; market: string; side: string; qty: number };
  fraction: number; // for reduce: share of the position sold
  price: number;
}

/** Compares positions before and after a check. */
export function diffPositions(before: Snapshot, live: Record<string, AccountState>): Change[] {
  const out: Change[] = [];
  const after = snapshotPositions(live);
  for (const [k, p] of Object.entries(after)) {
    const a = live[p.account]!;
    const price = a.lastPrices[p.symbol] ?? a.positions.find((x) => x.id === p.positionId)?.entryPrice ?? 0;
    const was = before[k];
    if (!was) out.push({ kind: "open", key: k, account: p.account, position: { id: p.positionId, symbol: p.symbol, market: p.market, side: p.side, qty: p.qty }, fraction: 1, price });
    else if (p.qty < was.qty - 1e-12) out.push({ kind: "reduce", key: k, account: p.account, position: { id: p.positionId, symbol: p.symbol, market: p.market, side: p.side, qty: was.qty }, fraction: 1 - p.qty / was.qty, price });
  }
  for (const [k, was] of Object.entries(before)) {
    if (after[k]) continue;
    const a = live[was.account];
    const last = a ? [...a.trades].reverse().find((t) => t.symbol === was.symbol) : undefined;
    const price = last?.exitPrice ?? a?.lastPrices[was.symbol] ?? 0;
    out.push({ kind: "close", key: k, account: was.account, position: { id: was.positionId, symbol: was.symbol, market: was.market, side: was.side, qty: was.qty }, fraction: 1, price });
  }
  return out;
}

function pushCapped<T>(arr: T[], item: T, cap: number): void {
  arr.push(item);
  if (arr.length > cap) arr.splice(0, arr.length - cap);
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const roundQty = (x: number) => Math.floor(x * 1e9) / 1e9;

interface AlpacaOrder {
  id: string;
  client_order_id: string;
  status: string;
  filled_qty: string | null;
  filled_avg_price: string | null;
}

function toMirror(o: AlpacaOrder, base: Omit<MirrorOrder, "id" | "clientId" | "status" | "filledQty" | "fillPrice">): MirrorOrder {
  return { ...base, id: o.id, clientId: o.client_order_id, status: o.status, filledQty: Number(o.filled_qty ?? 0) || 0, fillPrice: o.filled_avg_price ? Number(o.filled_avg_price) : null };
}

/**
 * Sends the simulator's changes in this check to the Alpaca paper account and refreshes earlier orders' fills.
 * Never throws: every problem is written to state.alpaca.errors and the simulator carries on.
 */
export async function syncAlpaca(state: BotState, before: Snapshot, now: number, env: Env = readEnv, accounts: Record<string, AccountState> = state.live): Promise<void> {
  const st = (state.alpaca ??= emptyAlpaca());
  st.checkedAt = now;
  const keys = alpacaKeys(env);
  if (!keys.ok) {
    st.connected = false;
    st.note = keys.why;
    return;
  }
  const c = new Client(keys.keyId, keys.secret);
  const err = (e: unknown) => pushCapped(st.errors, { at: now, message: e instanceof Error ? e.message : String(e) }, MAX_ERRORS_KEPT);

  // Lock 3: the account must be a paper account.
  try {
    const acct = await c.call<{ account_number: string; equity: string; cash: string; buying_power: string; status: string }>("GET", "/v2/account");
    if (!String(acct.account_number ?? "").startsWith("PA")) {
      st.connected = false;
      st.account = null;
      st.note = "Refused: that Alpaca account is not a paper (practice) account. Nothing was sent.";
      return;
    }
    st.account = { number: `…${String(acct.account_number).slice(-4)}`, equity: Number(acct.equity), cash: Number(acct.cash), buyingPower: Number(acct.buying_power), status: acct.status };
    st.connected = acct.status === "ACTIVE";
    st.note = st.connected ? "Connected to your Alpaca practice account. Every simulator trade is copied there." : `Alpaca practice account status is ${acct.status}; orders wait until it is ACTIVE.`;
  } catch (e) {
    st.connected = false;
    st.note = "Could not reach the Alpaca practice account (see errors). The simulator keeps running.";
    err(e);
    return;
  }
  if (!st.connected) return;

  // 1. Refresh fills of orders still open.
  for (const o of st.orders.filter((x) => !["filled", "canceled", "expired", "rejected"].includes(x.status)).slice(-30)) {
    try {
      const got = await c.call<AlpacaOrder>("GET", `/v2/orders/${o.id}`);
      o.status = got.status;
      o.filledQty = Number(got.filled_qty ?? 0) || 0;
      o.fillPrice = got.filled_avg_price ? Number(got.filled_avg_price) : null;
      if (o.side === "buy") {
        const link = Object.values(st.links).find((l) => l.buyOrderId === o.id);
        if (link) link.heldQty = o.filledQty;
      }
    } catch (e) {
      err(e);
    }
  }

  // 2. Copy this check's changes.
  for (const ch of diffPositions(before, accounts)) {
    const pos = ch.position;
    const sym = alpacaSymbol(pos);
    const skip = (why: string) => pushCapped(st.skipped, { at: now, account: ch.account, symbol: sym, why }, 50);
    if (pos.market === "option") {
      if (ch.kind === "open") skip("Options are not copied yet (the practice account needs options approval first).");
      continue;
    }
    if (pos.side !== "long") {
      if (ch.kind === "open") skip("Short trades are not copied: Alpaca does not allow fractional shorts, and crypto cannot be shorted.");
      continue;
    }
    if (pos.market === "stock" && !inRegularSession(now)) {
      if (ch.kind === "open") skip("Stock trades outside 9:30 AM to 4 PM New York are not copied (Alpaca takes small-share market orders in regular hours only).");
      if (ch.kind === "open") continue;
    }
    const tif = pos.market === "crypto" ? "gtc" : "day";
    try {
      if (ch.kind === "open") {
        const notional = round2(pos.qty * ch.price);
        if (notional < 1) {
          skip("Trade under $1, below Alpaca's minimum.");
          continue;
        }
        const clientId = `bot-${ch.account}-${pos.id}-b`.slice(0, 120);
        const o = await c.call<AlpacaOrder>("POST", "/v2/orders", { symbol: sym, side: "buy", type: "market", time_in_force: tif, notional: notional.toFixed(2), client_order_id: clientId });
        pushCapped(st.orders, toMirror(o, { account: ch.account, positionId: pos.id, symbol: sym, side: "buy", notional, qty: null, simPrice: ch.price, at: now }), MAX_ORDERS_KEPT);
        st.links[ch.key] = { account: ch.account, positionId: pos.id, symbol: sym, market: pos.market as "crypto" | "stock", buyOrderId: o.id, heldQty: Number(o.filled_qty ?? 0) || 0 };
        continue;
      }
      const link = st.links[ch.key];
      if (!link) continue; // the open was never copied (for example, opened outside regular hours)
      if (link.heldQty <= 0) {
        // Bought order not filled yet: cancel it instead of selling.
        if (ch.kind === "close") {
          await c.call("DELETE", `/v2/orders/${link.buyOrderId}`).catch(err);
          delete st.links[ch.key];
        }
        continue;
      }
      if (pos.market === "stock" && !inRegularSession(now)) {
        skip("Sell waits for regular hours; it will be sent at the next check after 9:30 AM New York.");
        continue;
      }
      // Never sell more than the practice account holds (Alpaca takes crypto fees out of the coins bought).
      let have = link.heldQty;
      try {
        const p = await c.call<{ qty: string }>("GET", `/v2/positions/${encodeURIComponent(sym.replace("/", ""))}`);
        have = Math.min(have, Number(p.qty) || 0);
      } catch {
        have = 0;
      }
      const qty = roundQty(ch.kind === "close" ? have : have * ch.fraction);
      if (qty <= 0) {
        if (ch.kind === "close") delete st.links[ch.key];
        continue;
      }
      const clientId = `bot-${ch.account}-${pos.id}-${ch.kind === "close" ? "s" : "p"}${now % 100000}`.slice(0, 120);
      const o = await c.call<AlpacaOrder>("POST", "/v2/orders", { symbol: sym, side: "sell", type: "market", time_in_force: tif, qty: String(qty), client_order_id: clientId });
      pushCapped(st.orders, toMirror(o, { account: ch.account, positionId: pos.id, symbol: sym, side: "sell", notional: null, qty, simPrice: ch.price, at: now }), MAX_ORDERS_KEPT);
      if (ch.kind === "close") delete st.links[ch.key];
      else link.heldQty = Math.max(0, link.heldQty - qty);
    } catch (e) {
      err(e);
    }
  }

  // 3. Sells that waited for regular hours: positions the simulator already closed but the practice account still holds.
  if (inRegularSession(now)) {
    const open = snapshotPositions(state.live);
    for (const [k, link] of Object.entries(st.links)) {
      if (open[k] || link.market !== "stock" || link.heldQty <= 0) continue;
      try {
        const o = await c.call<AlpacaOrder>("POST", "/v2/orders", { symbol: link.symbol, side: "sell", type: "market", time_in_force: "day", qty: String(roundQty(link.heldQty)), client_order_id: `bot-${link.account}-${link.positionId}-w${now % 100000}`.slice(0, 120) });
        pushCapped(st.orders, toMirror(o, { account: link.account, positionId: link.positionId, symbol: link.symbol, side: "sell", notional: null, qty: link.heldQty, simPrice: state.live[link.account]?.lastPrices[link.symbol] ?? 0, at: now }), MAX_ORDERS_KEPT);
        delete st.links[k];
      } catch (e) {
        err(e);
      }
    }
  }
}

/** Average gap between the simulator's price and Alpaca's real fill, in percent (positive = Alpaca filled worse). */
export function slippage(st: AlpacaState | null | undefined): { n: number; avgPct: number | null } {
  const filled = (st?.orders ?? []).filter((o) => o.fillPrice && o.simPrice > 0);
  if (!filled.length) return { n: 0, avgPct: null };
  const gaps = filled.map((o) => ((o.side === "buy" ? o.fillPrice! - o.simPrice : o.simPrice - o.fillPrice!) / o.simPrice) * 100);
  return { n: filled.length, avgPct: Math.round((gaps.reduce((s, x) => s + x, 0) / gaps.length) * 1000) / 1000 };
}
