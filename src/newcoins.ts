// The new-coin gate pipeline: its own $100 paper account.
//
// Each check it pulls the newest token listings from DexScreener's free public API and runs every coin
// through a line of gate agents. Each agent kills what fails its test and says why, so the dashboard can
// show the pile shrinking (e.g. 60 in, 2 left). What survives is bought in three pieces, never one order,
// and sold on a take-profit ladder with a trailing stop, a hard stop, a time limit and a rug guard.
//
// What free data can and can't check, said plainly:
// - Liquidity size: yes. Whether that liquidity is LOCKED: no (DexScreener's free API doesn't say).
// - Sniper / bundle share: approximated from trade counts and average trade size (no holder list in free data).
// - Smart wallets inside: not checkable for free; that gate passes everything and says so.
// - Real 5-minute volume: yes, plus a wash-trading check (volume far bigger than the pool).
//
// On Netlify this runs once per check (every 15 minutes), so stops are only seen at check time and a price can
// gap through them. Fast rechecks every few seconds need the bot running on a computer (the Sunday move).
// PAPER ONLY: nothing here signs a transaction, holds a wallet key or sends an order. Read-only public data.
import type { BotState } from "./types.ts";
import { NEW_COIN_RISK as R, RISK } from "./risk.ts";
import { round } from "./indicators.ts";
import { push } from "./activity.ts";

export const DEX_API = "https://api.dexscreener.com";
export const NEW_COIN_START = 100;
const CHAINS = ["solana", "base", "bsc", "ethereum"] as const;
/** Network cost per swap in dollars (rough, typical). */
const GAS: Record<string, number> = { solana: 0.01, base: 0.05, bsc: 0.1, ethereum: 3 };
const DEX_FEE = 0.003; // typical pool fee per swap
const EXTRA_SLIP = 0.005; // new pools move while you trade
const MAX_AGE_HOURS = 7 * 24;
const MIN_LIQ = 25_000;
const MIN_VOL_5M = 3_000;
const MIN_TXNS_5M = 15;
const MAX_WASH = 40; // 24h volume more than 40x the pool looks washed
const MAX_WHALE_SHARE = 0.02; // average 5-minute trade bigger than 2% of the pool = a few wallets doing the volume
const MAX_BUY_SELL = 5; // one-sided buying over the hour
const MAX_ROUND_TRIP = 0.04;
const LADDER = [0.25, 0.5, 1.0]; // sell a quarter of the size at +25%, +50%, +100%
const TRAIL = 0.2; // after the first rung, trail 20% under the best price

export interface DexPair {
  chainId: string;
  dexId?: string;
  url?: string;
  pairAddress: string;
  baseToken: { address: string; name?: string; symbol?: string };
  priceUsd?: string | number;
  txns?: Record<string, { buys?: number; sells?: number } | undefined>;
  volume?: Record<string, number | undefined>;
  priceChange?: Record<string, number | undefined>;
  liquidity?: { usd?: number };
  pairCreatedAt?: number;
}

export interface NcPiece {
  at: number;
  price: number;
  qty: number;
  usd: number;
  impactPct: number;
}

export interface NcPosition {
  id: string;
  symbol: string;
  chainId: string;
  pairAddress: string;
  tokenAddress: string;
  url?: string;
  pieces: NcPiece[];
  qty: number;
  qty0: number;
  /** Dollars spent including fees and network costs. */
  cost: number;
  avgPrice: number;
  entryTime: number;
  entryLiq: number;
  stop: number;
  bestPrice: number;
  ladderDone: number;
  lastPrice: number;
  lastLiq: number;
  lastAt: number;
  fees: number;
  proceeds: number;
}

export interface NcTrade {
  id: string;
  symbol: string;
  chainId: string;
  entryTime: number;
  exitTime: number;
  avgEntry: number;
  exitPrice: number;
  cost: number;
  proceeds: number;
  fees: number;
  netPnl: number;
  returnPct: number;
  pieces: number;
  reason: string;
}

export interface GateResult {
  id: string;
  agent: string;
  name: string;
  in: number;
  passed: number;
  killed: number;
  kills: { symbol: string; reason: string }[];
  /** Set when the gate can only approximate, or can't check at all, with free data. */
  limit?: string;
}

export interface Candidate {
  symbol: string;
  chainId: string;
  url?: string;
  price: number;
  liq: number;
  vol5m: number;
  ch5m: number;
  ch1h: number;
  ageH: number | null;
  /** The gate that killed it, or "passed". */
  stage: string;
  reason: string;
}

export interface Funnel {
  at: number;
  scanned: number;
  gates: GateResult[];
  survivors: string[];
  bought: string | null;
  candidates: Candidate[];
  notes: string[];
}

export interface NewCoinBook {
  startingBalance: number;
  cash: number;
  positions: NcPosition[];
  trades: NcTrade[];
  equityCurve: { t: number; equity: number }[];
  funnel: Funnel | null;
  totals: { checks: number; scanned: number; passed: number; bought: number };
  lastRunAt: number;
  seq: number;
}

export type Fetcher = (url: string) => Promise<unknown>;

export function emptyBook(): NewCoinBook {
  return { startingBalance: NEW_COIN_START, cash: NEW_COIN_START, positions: [], trades: [], equityCurve: [], funnel: null, totals: { checks: 0, scanned: 0, passed: 0, bought: 0 }, lastRunAt: 0, seq: 0 };
}

export const ncEquity = (b: NewCoinBook): number => b.cash + b.positions.reduce((s, p) => s + p.qty * p.lastPrice, 0);

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
};
const fmt$ = (n: number): string => (n >= 1e6 ? `$${round(n / 1e6, 1)}M` : n >= 1e3 ? `$${round(n / 1e3, 1)}k` : `$${round(n, 0)}`);
const sym = (p: DexPair): string => (p.baseToken.symbol || p.baseToken.address.slice(0, 6)).slice(0, 16);

/** Average fill for a swap of `usd` against a pool holding `liq` dollars (constant-product pool, half the liquidity per side). */
export function fillPrice(price: number, usd: number, liq: number, side: "buy" | "sell"): { price: number; impactPct: number } {
  const side$ = Math.max(liq / 2, 1);
  const impact = usd / (side$ + usd) + EXTRA_SLIP;
  return { price: side === "buy" ? price * (1 + impact) : price * (1 - impact), impactPct: round(impact * 100, 2) };
}

/** Cost of buying and later selling one piece, as a share of the piece: pool fees, price impact and network costs. */
export function roundTripCost(piece: number, liq: number, chain: string): number {
  const impact = 2 * (piece / (Math.max(liq / 2, 1) + piece) + EXTRA_SLIP);
  return 2 * DEX_FEE + impact + (2 * (GAS[chain] ?? 1)) / Math.max(piece, 0.01);
}

const pieceSize = (b: NewCoinBook): number => (b.startingBalance * R.positionShare) / R.pieces;

function view(p: DexPair, now: number): Omit<Candidate, "stage" | "reason"> {
  return {
    symbol: sym(p),
    chainId: p.chainId,
    url: p.url,
    price: num(p.priceUsd),
    liq: num(p.liquidity?.usd),
    vol5m: num(p.volume?.m5),
    ch5m: num(p.priceChange?.m5),
    ch1h: num(p.priceChange?.h1),
    ageH: p.pairCreatedAt ? round((now - p.pairCreatedAt) / 3_600_000, 1) : null,
  };
}

type Test = (p: DexPair, now: number) => string | null;

function closedLossToday(b: NewCoinBook, now: number): number {
  const day = new Date(now).toISOString().slice(0, 10);
  return -b.trades.filter((t) => new Date(t.exitTime).toISOString().slice(0, 10) === day).reduce((s, t) => s + t.netPnl, 0);
}

/** Runs every pair through the gate agents. Pure: decides, doesn't trade. */
export function runGates(pairs: DexPair[], b: NewCoinBook, now: number): Funnel {
  const piece = pieceSize(b);
  const held = new Set(b.positions.map((p) => p.tokenAddress));
  const recent = new Set(b.trades.filter((t) => now - t.exitTime < R.cooldownHours * 3_600_000).map((t) => t.symbol));
  const gates: { id: string; agent: string; name: string; test: Test; limit?: string }[] = [
    {
      id: "scan", agent: "01", name: "Scanner",
      test: (p) => {
        if (!(num(p.priceUsd) > 0)) return "no price yet";
        if (!(CHAINS as readonly string[]).includes(p.chainId)) return `chain ${p.chainId} not covered`;
        if (p.pairCreatedAt && now - p.pairCreatedAt > MAX_AGE_HOURS * 3_600_000) return "older than 7 days, not a new coin";
        return null;
      },
    },
    {
      id: "liquidity", agent: "02", name: "Liquidity", limit: "Checks pool size only. Free data doesn't show whether the liquidity is locked.",
      test: (p) => (num(p.liquidity?.usd) < MIN_LIQ ? `pool too shallow (${fmt$(num(p.liquidity?.usd))}, needs ${fmt$(MIN_LIQ)})` : null),
    },
    {
      id: "volume", agent: "03", name: "5-min volume",
      test: (p) => {
        const v = num(p.volume?.m5);
        const tx = num(p.txns?.m5?.buys) + num(p.txns?.m5?.sells);
        if (v < MIN_VOL_5M) return `volume too thin (${fmt$(v)} in 5 minutes)`;
        if (tx < MIN_TXNS_5M) return `only ${tx} trades in 5 minutes`;
        const liq = num(p.liquidity?.usd);
        if (liq > 0 && num(p.volume?.h24) / liq > MAX_WASH) return `volume looks washed (24h is ${round(num(p.volume?.h24) / liq, 0)}x the pool)`;
        return null;
      },
    },
    {
      id: "holders", agent: "04", name: "Sniper / bundle", limit: "Approximate: no holder list in free data, so it reads trade sizes and buy/sell balance.",
      test: (p) => {
        const liq = num(p.liquidity?.usd);
        const tx5 = num(p.txns?.m5?.buys) + num(p.txns?.m5?.sells);
        const avg = tx5 > 0 ? num(p.volume?.m5) / tx5 : 0;
        if (liq > 0 && avg / liq > MAX_WHALE_SHARE) return `a few big wallets doing the volume (avg trade ${fmt$(avg)})`;
        const b1 = num(p.txns?.h1?.buys);
        const s1 = num(p.txns?.h1?.sells);
        if (b1 > 20 && s1 === 0) return "no sellers in an hour (possible honeypot)";
        if (s1 > 0 && b1 / s1 > MAX_BUY_SELL) return `one-sided buying (${b1} buys vs ${s1} sells), bundle-like`;
        return null;
      },
    },
    {
      id: "fees", agent: "05", name: "Spread / fees",
      test: (p) => {
        const c = roundTripCost(piece, num(p.liquidity?.usd), p.chainId);
        return c > MAX_ROUND_TRIP ? `round trip would cost ${round(c * 100, 1)}% (fees, price impact, network)` : null;
      },
    },
    {
      id: "trend", agent: "06", name: "Trend",
      test: (p) => {
        const m5 = num(p.priceChange?.m5);
        const h1 = num(p.priceChange?.h1);
        if (h1 <= 0) return `falling over the hour (${round(h1, 1)}%)`;
        if (m5 <= 0) return `falling over 5 minutes (${round(m5, 1)}%)`;
        if (h1 > 150) return `already pumped ${round(h1, 0)}% this hour`;
        if (m5 > 25) return `spiking ${round(m5, 0)}% in 5 minutes, too late`;
        return null;
      },
    },
    { id: "smart", agent: "07", name: "Smart wallets", limit: "Not checkable with free data. Passes everything.", test: () => null },
    {
      id: "risk", agent: "08", name: "Risk",
      test: (p) => {
        if (held.has(p.baseToken.address)) return "already holding it";
        if (recent.has(sym(p))) return `traded in the last ${R.cooldownHours} hours`;
        return null;
      },
    },
  ];
  let pile = pairs;
  const out: GateResult[] = [];
  const fate = new Map<DexPair, { stage: string; reason: string }>();
  for (const g of gates) {
    const next: DexPair[] = [];
    const kills: { symbol: string; reason: string }[] = [];
    for (const p of pile) {
      const why = g.test(p, now);
      if (why) {
        kills.push({ symbol: sym(p), reason: why });
        fate.set(p, { stage: g.id, reason: why });
      } else next.push(p);
    }
    out.push({ id: g.id, agent: g.agent, name: g.name, in: pile.length, passed: next.length, killed: kills.length, kills: kills.slice(0, 12), ...(g.limit ? { limit: g.limit } : {}) });
    pile = next;
  }
  const notes: string[] = [];
  const eq = ncEquity(b);
  const lossToday = closedLossToday(b, now);
  let blocked: string | null = null;
  if (b.startingBalance - eq >= RISK.killSwitchLossPct * b.startingBalance) blocked = `kill switch: down ${round(((b.startingBalance - eq) / b.startingBalance) * 100, 1)}% from the start`;
  else if (lossToday >= R.dailyLossPct * b.startingBalance) blocked = `daily loss stop hit (${fmt$(lossToday)} today)`;
  else if (b.positions.length >= R.maxOpen) blocked = `already ${b.positions.length} coins open (max ${R.maxOpen})`;
  else if (b.cash < piece) blocked = "not enough cash for a piece";
  if (blocked && pile.length) notes.push(`Survivors not bought: ${blocked}.`);
  const score = (p: DexPair) => num(p.priceChange?.m5) * Math.log10(1 + num(p.volume?.m5));
  pile.sort((a, z) => score(z) - score(a));
  const pick = blocked ? null : pile[0] ?? null;
  for (const p of pile) fate.set(p, { stage: "passed", reason: p === pick ? "bought first piece" : blocked ?? "ranked below the pick" });
  const candidates = pairs
    .map((p) => ({ ...view(p, now), ...(fate.get(p) ?? { stage: "scan", reason: "" }) }))
    .sort((a, z) => (z.stage === "passed" ? 1 : 0) - (a.stage === "passed" ? 1 : 0) || z.vol5m - a.vol5m)
    .slice(0, 40);
  return { at: now, scanned: pairs.length, gates: out, survivors: pile.map(sym), bought: pick ? sym(pick) : null, candidates, notes, ...(pick ? { pickPair: pick } : {}) } as Funnel & { pickPair?: DexPair };
}

function buyPiece(b: NewCoinBook, pos: NcPosition, price: number, liq: number, now: number): void {
  const usd = Math.min(pieceSize(b), b.cash);
  const gas = GAS[pos.chainId] ?? 1;
  const fee = usd * DEX_FEE + gas;
  const f = fillPrice(price, usd - fee, liq, "buy");
  const qty = (usd - fee) / f.price;
  b.cash -= usd;
  pos.pieces.push({ at: now, price: round(f.price, 10), qty, usd: round(usd, 4), impactPct: f.impactPct });
  pos.qty += qty;
  pos.qty0 = pos.qty;
  pos.cost += usd;
  pos.fees += fee;
  pos.avgPrice = pos.cost / pos.qty;
  pos.stop = Math.max(pos.stop, pos.avgPrice * (1 - R.stopPct));
}

function sell(b: NewCoinBook, pos: NcPosition, qty: number, price: number, liq: number): number {
  const gross = qty * price;
  const f = fillPrice(price, gross, liq, "sell");
  const gas = GAS[pos.chainId] ?? 1;
  const fee = qty * f.price * DEX_FEE + gas;
  const net = Math.max(0, qty * f.price - fee);
  b.cash += net;
  pos.qty -= qty;
  pos.fees += fee;
  pos.proceeds += net;
  return f.price;
}

function close(state: BotState, b: NewCoinBook, pos: NcPosition, price: number, liq: number, now: number, reason: string): void {
  const exitPrice = sell(b, pos, pos.qty, price, liq);
  const net = pos.proceeds - pos.cost;
  const t: NcTrade = {
    id: `nc-${++b.seq}`, symbol: pos.symbol, chainId: pos.chainId, entryTime: pos.entryTime, exitTime: now, avgEntry: pos.avgPrice, exitPrice: round(exitPrice, 10),
    cost: round(pos.cost, 4), proceeds: round(pos.proceeds, 4), fees: round(pos.fees, 4), netPnl: round(net, 4), returnPct: round((net / pos.cost) * 100, 2), pieces: pos.pieces.length, reason,
  };
  b.trades.push(t);
  if (b.trades.length > 200) b.trades.splice(0, b.trades.length - 200);
  b.positions = b.positions.filter((p) => p !== pos);
  push(state, { at: now, kind: "close", account: "New coins", symbol: pos.symbol, side: "long", title: `New coins sold ${pos.symbol}: ${net >= 0 ? "+" : ""}$${round(net, 2)}`, detail: reason, pnl: round(net, 2) });
}

/** Manages open coins with the latest pool reading: rug guard, stop, ladder, trail, time limit, next piece. */
export function managePosition(state: BotState, b: NewCoinBook, pos: NcPosition, p: DexPair | undefined, now: number): void {
  if (!p || !(num(p.priceUsd) > 0)) {
    if (now - pos.lastAt > 2 * 3_600_000) close(state, b, pos, pos.lastPrice * 0.5, pos.lastLiq * 0.5, now, "Pool stopped reporting for 2 hours; sold at a modeled 50% haircut.");
    return;
  }
  const price = num(p.priceUsd);
  const liq = num(p.liquidity?.usd);
  pos.lastPrice = price;
  pos.lastLiq = liq;
  pos.lastAt = now;
  pos.bestPrice = Math.max(pos.bestPrice, price);
  if (liq < pos.entryLiq * (1 - R.rugLiquidityDrop)) return close(state, b, pos, price, liq, now, `Rug guard: pool liquidity fell from ${fmt$(pos.entryLiq)} to ${fmt$(liq)}.`);
  if (price <= pos.stop) return close(state, b, pos, price, liq, now, pos.ladderDone > 0 ? `Trailing stop hit at $${round(price, 8)}.` : `Stop hit: ${round(R.stopPct * 100, 0)}% under the average entry.`);
  while (pos.ladderDone < LADDER.length && price >= pos.avgPrice * (1 + LADDER[pos.ladderDone]!)) {
    const k = pos.ladderDone;
    const q = Math.min(pos.qty, pos.qty0 / (LADDER.length + 1));
    const fill = sell(b, pos, q, price, liq);
    pos.ladderDone++;
    pos.stop = Math.max(pos.stop, k === 0 ? pos.avgPrice : pos.avgPrice * (1 + LADDER[k - 1]!));
    push(state, { at: now, kind: "partial", account: "New coins", symbol: pos.symbol, side: "long", title: `New coins sold a quarter of ${pos.symbol} at +${LADDER[k]! * 100}%`, detail: `Ladder rung ${k + 1} of ${LADDER.length} at $${round(fill, 8)}. Stop raised to $${round(pos.stop, 8)}.` });
  }
  if (pos.ladderDone > 0) pos.stop = Math.max(pos.stop, pos.bestPrice * (1 - TRAIL));
  if (now - pos.entryTime >= R.maxHoldHours * 3_600_000) return close(state, b, pos, price, liq, now, `Time limit: held ${R.maxHoldHours} hours.`);
  // Next piece only while the trade is working and the pool still passes the basics.
  if (pos.pieces.length < R.pieces && pos.ladderDone === 0 && price >= pos.avgPrice && liq >= MIN_LIQ && b.cash >= pieceSize(b) * 0.99) {
    buyPiece(b, pos, price, liq, now);
    push(state, { at: now, kind: "open", account: "New coins", symbol: pos.symbol, side: "long", title: `New coins bought piece ${pos.pieces.length} of ${R.pieces} of ${pos.symbol}`, detail: `Still above the average entry. Fill $${round(pos.pieces[pos.pieces.length - 1]!.price, 8)}, price impact ${pos.pieces[pos.pieces.length - 1]!.impactPct}%.` });
  }
}

function arr(j: unknown): DexPair[] {
  const a = Array.isArray(j) ? j : j && typeof j === "object" && Array.isArray((j as { pairs?: unknown }).pairs) ? (j as { pairs: unknown[] }).pairs : [];
  return a.filter((x): x is DexPair => !!x && typeof x === "object" && typeof (x as DexPair).pairAddress === "string" && !!(x as DexPair).baseToken?.address);
}

/** One check: manage open coins, scan new listings, run the gates, buy the first piece of the top survivor. */
export async function stepNewCoins(state: BotState, now: number, get: Fetcher): Promise<void> {
  const b = (state.newcoins ??= emptyBook());
  const notes: string[] = [];
  // 1. Open coins.
  const byChain = new Map<string, NcPosition[]>();
  for (const p of b.positions) byChain.set(p.chainId, [...(byChain.get(p.chainId) ?? []), p]);
  for (const [chain, list] of byChain) {
    let pairs: DexPair[] = [];
    try {
      pairs = arr(await get(`${DEX_API}/latest/dex/pairs/${chain}/${list.map((p) => p.pairAddress).join(",")}`));
    } catch (e) {
      notes.push(`Couldn't read open ${chain} pools: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    for (const pos of [...list]) managePosition(state, b, pos, pairs.find((x) => x.pairAddress === pos.pairAddress), now);
  }
  // 2. Newest listings (profiles and boosts), up to 30 tokens per chain.
  const tokens = new Map<string, Set<string>>();
  for (const path of ["/token-profiles/latest/v1", "/token-boosts/latest/v1"]) {
    try {
      const j = await get(DEX_API + path);
      for (const t of Array.isArray(j) ? j : []) {
        const c = (t as { chainId?: string }).chainId;
        const a = (t as { tokenAddress?: string }).tokenAddress;
        if (typeof c === "string" && typeof a === "string" && (CHAINS as readonly string[]).includes(c)) {
          const s = tokens.get(c) ?? new Set<string>();
          if (s.size < 30) s.add(a);
          tokens.set(c, s);
        }
      }
    } catch (e) {
      notes.push(`Listing feed ${path} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const pairs: DexPair[] = [];
  for (const [chain, set] of tokens) {
    try {
      const all = arr(await get(`${DEX_API}/tokens/v1/${chain}/${[...set].join(",")}`));
      // Best pool per token (deepest liquidity).
      const best = new Map<string, DexPair>();
      for (const p of all) {
        const k = p.baseToken.address;
        if (!set.has(k)) continue;
        const cur = best.get(k);
        if (!cur || num(p.liquidity?.usd) > num(cur.liquidity?.usd)) best.set(k, p);
      }
      pairs.push(...best.values());
    } catch (e) {
      notes.push(`Couldn't read ${chain} pools: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // 3. Gates and the first piece.
  const f = runGates(pairs, b, now) as Funnel & { pickPair?: DexPair };
  const pick = f.pickPair;
  delete f.pickPair;
  f.notes.push(...notes);
  if (pick) {
    const pos: NcPosition = {
      id: `ncp-${++b.seq}`, symbol: sym(pick), chainId: pick.chainId, pairAddress: pick.pairAddress, tokenAddress: pick.baseToken.address, url: pick.url,
      pieces: [], qty: 0, qty0: 0, cost: 0, avgPrice: 0, entryTime: now, entryLiq: num(pick.liquidity?.usd), stop: 0, bestPrice: num(pick.priceUsd), ladderDone: 0,
      lastPrice: num(pick.priceUsd), lastLiq: num(pick.liquidity?.usd), lastAt: now, fees: 0, proceeds: 0,
    };
    buyPiece(b, pos, num(pick.priceUsd), num(pick.liquidity?.usd), now);
    b.positions.push(pos);
    b.totals.bought++;
    const pc = pos.pieces[0]!;
    push(state, { at: now, kind: "open", account: "New coins", symbol: pos.symbol, side: "long", title: `New coins bought piece 1 of ${R.pieces} of ${pos.symbol}`, detail: `Passed all 8 gates out of ${f.scanned} scanned. Fill $${round(pc.price, 8)}, price impact ${pc.impactPct}%, stop $${round(pos.stop, 8)}.` });
  }
  b.funnel = f;
  b.totals.checks++;
  b.totals.scanned += f.scanned;
  b.totals.passed += f.survivors.length;
  b.lastRunAt = now;
  // One balance point per 5 minutes, so fast rechecks on a computer don't crowd out the history.
  const lastPt = b.equityCurve[b.equityCurve.length - 1];
  if (!lastPt || now - lastPt.t >= 5 * 60_000) b.equityCurve.push({ t: now, equity: round(ncEquity(b), 4) });
  else lastPt.equity = round(ncEquity(b), 4);
  if (b.equityCurve.length > 600) b.equityCurve.splice(0, b.equityCurve.length - 600);
}

/** The free fetcher used on Netlify (and on a computer). Read-only GET with a timeout. */
export async function dexGet(url: string): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** The new-coin positions in the exit guard's heatmap format (0 = far from the limit, 1 = at it). */
export function ncRiskRows(b: NewCoinBook | undefined): import("./risk.ts").RiskRow[] {
  if (!b) return [];
  const eq = ncEquity(b);
  const lost = Math.max(0, b.startingBalance - eq);
  const clamp = (x: number) => round(Math.max(0, Math.min(1, x)), 3);
  return b.positions.map((p) => {
    const toStop = p.avgPrice > p.stop ? (p.lastPrice - p.stop) / (p.avgPrice - p.stop) : 1;
    const down = Math.max(0, p.cost - p.qty * p.lastPrice - p.proceeds);
    const value = p.qty * p.lastPrice;
    return {
      account: "new-coins",
      symbol: p.symbol,
      positionId: p.id,
      stop: { used: clamp(1 - toStop), text: `stop $${round(p.stop, 8)}, price $${round(p.lastPrice, 8)}` },
      loss: { used: clamp(down / (p.cost * R.stopPct || 1)), text: `$${round(down, 2)} down of $${round(p.cost * R.stopPct, 2)} at the stop` },
      size: { used: clamp(value / (b.startingBalance * R.positionShare)), text: `${round((value / Math.max(eq, 0.01)) * 100, 1)}% of the account, ${p.pieces.length} of ${R.pieces} pieces` },
      account_dd: { used: clamp(lost / (b.startingBalance * RISK.killSwitchLossPct)), text: `account down $${round(lost, 2)}, kill switch at $${round(b.startingBalance * RISK.killSwitchLossPct, 2)}` },
    };
  });
}
