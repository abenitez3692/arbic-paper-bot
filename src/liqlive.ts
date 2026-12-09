// Liquidation Hunter, live part (own-computer mode). PAPER ONLY.
//   - Keeps the Kraken Futures liquidation feed open (public, no account).
//   - Every 15 seconds: reads the order books of five coins (Alpaca's free crypto book; Coinbase's if Alpaca's fails),
//     records one reading per coin, and steps the two shadow paper accounts.
//   - Every hour: refits the Hawkes cascade model per coin. Every 5 minutes: saves readings and liquidations to disk.
//   - Every 12 hours: the walk-forward test decides which version, if any, is promoted.
// Only a promoted version's trades are copied to the Alpaca practice (paper) account, through the same mirror as the
// rest of the bot. Market data hosts here are read-only; the only order path is alpaca.ts (paper host, locked).
import type { AccountState, BotState } from "./types.ts";
import type { Storage } from "./storage.ts";
import { newAccount } from "./engine.ts";
import { round } from "./indicators.ts";
import { alpacaKeys, snapshotPositions, type Snapshot } from "./alpaca.ts";
import { coinbaseJSON } from "./data.ts";
import { fitHawkes, intensity, median, sizeWeight, type HawkesEvent, type HawkesFit } from "./hawkes.ts";
import { bookOk, imbalance, microOffsetBps, mid, parseAlpacaBooks, parseCoinbaseBook, spreadBps, type Book } from "./orderbook.ts";
import { KrakenLiqFeed, type FeedStatus, type LiqEvent } from "./liqfeeds.ts";
import {
  LIQ_COINS, LIQ_IDS, LIQ_NAMES, PARAMS, fitModel, liqCfg, packSample, stepLiq, unpackSample, walkForward,
  type LiqModel, type LiqSample, type LiqVariant, type WalkForwardReport,
} from "./liqhunter.ts";

export const SAMPLE_EVERY_MS = 15_000;
const FIT_EVERY_MS = 60 * 60_000;
const FLUSH_EVERY_MS = 5 * 60_000;
const WF_EVERY_MS = 12 * 60 * 60_000;
const FIT_WINDOW_MS = 48 * 60 * 60_000;
const KEEP_DAYS = 21;
const WF_DAYS = 14;
const ALPACA_BOOKS = "https://data.alpaca.markets/v1beta3/crypto/us/latest/orderbooks"; // read-only market data

export interface CoinFit extends HawkesFit {
  at: number;
  typicalUsd: number;
}

export interface LiqState {
  startedAt: number;
  accounts: Record<string, AccountState>;
  cooldown: Record<string, Record<string, number>>;
  theta: Record<LiqVariant, number>;
  model: LiqModel | null;
  /** Size-weighted fits (improved) and plain fits (as posted), per coin. */
  fits: Record<string, CoinFit>;
  fits0: Record<string, CoinFit>;
  feed: FeedStatus | null;
  book: { source: string; ok: boolean; at: number; note: string };
  promoted: LiqVariant | null;
  promotedAt: number;
  wf: WalkForwardReport | null;
  latest: Record<string, LiqSample>;
  log: { at: number; account: string; text: string }[];
  counts: { readings: number; liquidations: number; savedDays: number };
}

export function ensureLiqState(state: BotState, now: number): LiqState {
  const st = (state.liq ??= {
    startedAt: now, accounts: {}, cooldown: {}, theta: { original: 4, improved: 4 }, model: null, fits: {}, fits0: {}, feed: null,
    book: { source: "", ok: false, at: 0, note: "not started" }, promoted: null, promotedAt: 0, wf: null, latest: {}, log: [],
    counts: { readings: 0, liquidations: 0, savedDays: 0 },
  });
  for (const v of ["original", "improved"] as LiqVariant[]) {
    const id = LIQ_IDS[v];
    if (!st.accounts[id]) st.accounts[id] = newAccount(liqCfg(v), "live", now);
    st.cooldown[id] ??= {};
  }
  return st;
}

// ------------------------------------------------------------------ readings from memory (pure, tested)

export interface CoinMemory {
  events: LiqEvent[]; // sorted by time
  mids: { t: number; mid: number }[];
  heat: { t: number; ex: number }[];
}

export const emptyMemory = (): CoinMemory => ({ events: [], mids: [], heat: [] });

function flow(events: LiqEvent[], since: number): number {
  let up = 0;
  let down = 0;
  for (let i = events.length - 1; i >= 0 && events[i]!.t > since; i--) {
    const e = events[i]!;
    if (e.liq === "short") up += e.usd;
    else down += e.usd;
  }
  return up + down > 0 ? (up - down) / (up + down) : 0;
}

/** Builds one reading for one coin and remembers its price and cascade level for the next ones. */
export function buildSample(coin: string, now: number, book: Book, mem: CoinMemory, fit: CoinFit | undefined, fit0: CoinFit | undefined): LiqSample {
  const m = mid(book);
  const recent = mem.events.filter((e) => e.t > now - 2 * 3600_000);
  const ratio = (f: CoinFit | undefined, weighted: boolean): number => {
    if (!f) return 0;
    const ev: HawkesEvent[] = recent.map((e) => ({ t: e.t / 1000, w: weighted ? sizeWeight(e.usd, f.typicalUsd) : 1 }));
    return intensity(ev, now / 1000, f) / f.nu;
  };
  const ex = ratio(fit, true);
  const ex0 = ratio(fit0, false);
  mem.heat.push({ t: now, ex });
  while (mem.heat.length && mem.heat[0]!.t < now - 10 * 60_000) mem.heat.shift();
  const pk = mem.heat.reduce((s, h) => Math.max(s, h.ex), 0);
  mem.mids.push({ t: now, mid: m });
  while (mem.mids.length && mem.mids[0]!.t < now - 30 * 60_000) mem.mids.shift();
  let vol = 0;
  if (mem.mids.length >= 20) {
    const r: number[] = [];
    for (let i = 1; i < mem.mids.length; i++) r.push(Math.log(mem.mids[i]!.mid / mem.mids[i - 1]!.mid));
    const mean = r.reduce((s, x) => s + x, 0) / r.length;
    const sd = Math.sqrt(r.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, r.length - 1));
    const step = (mem.mids[mem.mids.length - 1]!.t - mem.mids[0]!.t) / (mem.mids.length - 1);
    vol = step > 0 ? sd * Math.sqrt((15 * 60_000) / step) * 1e4 : 0;
  }
  const ago = [...mem.mids].reverse().find((x) => x.t <= now - 4.5 * 60_000);
  const r5 = ago ? (m / ago.mid - 1) * 1e4 : 0;
  return {
    t: now, coin, mid: m, spr: round(spreadBps(book), 3), mic: round(microOffsetBps(book), 3), imb: round(imbalance(book), 4),
    ex: round(ex, 3), ex0: round(ex0, 3), n2: recent.filter((e) => e.t > now - 120_000).length,
    fl2: round(flow(recent, now - 120_000), 3), fl10: round(flow(recent, now - 600_000), 3), pk: round(pk, 3), vol: round(vol, 2), r5: round(r5, 2),
  };
}

export function fitCoin(events: LiqEvent[], now: number, weighted: boolean): CoinFit | null {
  const win = events.filter((e) => e.t > now - FIT_WINDOW_MS);
  const typicalUsd = median(win.map((e) => e.usd));
  const ev: HawkesEvent[] = win.map((e) => ({ t: e.t / 1000, w: weighted ? sizeWeight(e.usd, typicalUsd) : 1 }));
  // Window starts at the first liquidation seen (the bot may have been off before that), ends now.
  const f = ev.length ? fitHawkes(ev, ev[0]!.t, now / 1000) : null;
  return f ? { ...f, at: now, typicalUsd } : null;
}

// ------------------------------------------------------------------ the runner

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const chunkKey = (kind: "s" | "e", t: number) => `liq/${kind}/${dayOf(t)}/${new Date(t).toISOString().slice(11, 16).replace(":", "")}`;

export interface LiqHooks {
  /** Called after a step that changed a copied account: send its changes to the Alpaca practice account. */
  copy: (before: Snapshot, accounts: Record<string, AccountState>) => Promise<void>;
  changed: () => void;
  error: (source: string, e: unknown) => void;
}

export class LiqHunter {
  private readonly state: BotState;
  private readonly storage: Storage;
  private readonly hooks: LiqHooks;
  private readonly mem = new Map<string, CoinMemory>();
  private feed: KrakenLiqFeed | null = null;
  private timers: NodeJS.Timeout[] = [];
  private sampleBuf: LiqSample[] = [];
  private eventBuf: LiqEvent[] = [];
  private busy = false;
  private wfRunning = false;
  private lastFit = 0;
  private lastFlush = Date.now();

  constructor(state: BotState, storage: Storage, hooks: LiqHooks) {
    this.state = state;
    this.storage = storage;
    this.hooks = hooks;
    for (const c of LIQ_COINS) this.mem.set(c, emptyMemory());
  }

  get st(): LiqState {
    return ensureLiqState(this.state, Date.now());
  }

  async start(): Promise<void> {
    const now = Date.now();
    ensureLiqState(this.state, now);
    await this.loadRecentEvents(now).catch((e) => this.hooks.error("liquidation hunter: loading history", e));
    this.refit(now);
    this.feed = new KrakenLiqFeed((e) => this.onLiquidation(e));
    this.st.feed = this.feed.status;
    this.feed.start();
    const loop = setInterval(() => void this.tick(), SAMPLE_EVERY_MS);
    loop.unref?.();
    this.timers.push(loop);
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.feed?.stop();
    await this.flush().catch(() => undefined);
  }

  private onLiquidation(e: LiqEvent): void {
    const m = this.mem.get(e.coin);
    if (!m) return;
    // Snapshot trades can arrive slightly out of order: insert in time order.
    let i = m.events.length;
    while (i > 0 && m.events[i - 1]!.t > e.t) i--;
    m.events.splice(i, 0, e);
    while (m.events.length && m.events[0]!.t < Date.now() - FIT_WINDOW_MS) m.events.shift();
    this.eventBuf.push(e);
    this.st.counts.liquidations += 1;
  }

  private async loadRecentEvents(now: number): Promise<void> {
    for (let d = 2; d >= 0; d--) {
      const day = dayOf(now - d * 86400_000);
      for (const key of await this.storage.list(`liq/e/${day}/`)) {
        const rows = (await this.storage.getJSON<unknown[][]>(key)) ?? [];
        for (const r of rows) {
          const [t, coin, liq, usd, venue] = r as [number, string, string, number, string];
          if (t > now - FIT_WINDOW_MS && this.mem.has(coin) && (liq === "long" || liq === "short")) this.mem.get(coin)!.events.push({ t, coin, liq, usd, venue, id: `saved:${t}:${usd}` });
        }
      }
    }
    for (const m of this.mem.values()) m.events.sort((a, b) => a.t - b.t);
  }

  private refit(now: number): void {
    this.lastFit = now;
    for (const [coin, m] of this.mem) {
      const f = fitCoin(m.events, now, true);
      const f0 = fitCoin(m.events, now, false);
      if (f) this.st.fits[coin] = f;
      if (f0) this.st.fits0[coin] = f0;
    }
  }

  private async books(now: number): Promise<Record<string, Book>> {
    const out: Record<string, Book> = {};
    const want = LIQ_COINS.map((c) => `${c}/USD`);
    const notes: string[] = [];
    try {
      const keys = alpacaKeys();
      const headers: Record<string, string> = { Accept: "application/json" };
      if (keys.ok) {
        headers["APCA-API-KEY-ID"] = keys.keyId;
        headers["APCA-API-SECRET-KEY"] = keys.secret;
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(`${ALPACA_BOOKS}?symbols=${encodeURIComponent(want.join(","))}`, { headers, signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const got = parseAlpacaBooks(await res.json(), now);
        for (const c of LIQ_COINS) if (bookOk(got[`${c}/USD`])) out[c] = got[`${c}/USD`]!;
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      notes.push(`Alpaca book: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const c of LIQ_COINS) {
      if (out[c]) continue;
      try {
        const b = parseCoinbaseBook(await coinbaseJSON(`https://api.exchange.coinbase.com/products/${c}-USD/book?level=2`), now);
        if (bookOk(b)) out[c] = b;
      } catch (e) {
        notes.push(`Coinbase ${c}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const sources = [...new Set(Object.values(out).map((b) => b.source))];
    this.st.book = { source: sources.join(" + ") || "none", ok: Object.keys(out).length > 0, at: now, note: notes.length ? notes.slice(0, 2).join("; ") : `${Object.keys(out).length} of ${LIQ_COINS.length} books` };
    return out;
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const now = Date.now();
    try {
      if (now - this.lastFit >= FIT_EVERY_MS) this.refit(now);
      const books = await this.books(now);
      const st = this.st;
      const promoted = st.promoted ? LIQ_IDS[st.promoted] : null;
      const before = snapshotPositions(st.accounts);
      let copyNeeded = false;
      for (const coin of LIQ_COINS) {
        const book = books[coin];
        if (!book) continue;
        const s = buildSample(coin, now, book, this.mem.get(coin)!, st.fits[coin], st.fits0[coin]);
        st.latest[coin] = s;
        st.counts.readings += 1;
        this.sampleBuf.push(s);
        for (const v of ["original", "improved"] as LiqVariant[]) {
          const id = LIQ_IDS[v];
          const acct = st.accounts[id]!;
          const did = stepLiq({ v, cfg: liqCfg(v), acct, theta: st.theta[v], model: v === "improved" ? st.model : null, cooldown: st.cooldown[id]!, version: 1 }, s);
          if (did) {
            st.log.push({ at: now, account: id, text: did });
            if (st.log.length > 60) st.log.splice(0, st.log.length - 60);
            if (id === promoted) copyNeeded = true;
          }
        }
      }
      // A demoted version's positions already copied to Alpaca still get their sells copied.
      const linked = new Set(Object.values(this.state.alpaca?.links ?? {}).map((l) => l.account));
      if (copyNeeded || Object.values(LIQ_IDS).some((id) => linked.has(id))) {
        const copied: Record<string, AccountState> = {};
        for (const id of Object.values(LIQ_IDS)) if (id === promoted || linked.has(id)) copied[id] = st.accounts[id]!;
        const mine: Snapshot = Object.fromEntries(Object.entries(before).filter(([, p]) => copied[p.account]));
        await this.hooks.copy(mine, copied);
      }
      if (now - this.lastFlush >= FLUSH_EVERY_MS) await this.flush();
      if (!this.wfRunning && now - (st.wf?.ranAt ?? 0) >= WF_EVERY_MS) void this.runWalkForward();
      this.hooks.changed();
    } catch (e) {
      this.hooks.error("liquidation hunter", e);
    } finally {
      this.busy = false;
    }
  }

  private async flush(): Promise<void> {
    const now = Date.now();
    this.lastFlush = now;
    const s = this.sampleBuf.splice(0);
    const e = this.eventBuf.splice(0);
    if (s.length) await this.storage.setJSON(chunkKey("s", now), s.map(packSample));
    if (e.length) await this.storage.setJSON(chunkKey("e", now), e.map((x) => [x.t, x.coin, x.liq, round(x.usd, 2), x.venue]));
    // Keep three weeks of recordings.
    const old = dayOf(now - (KEEP_DAYS + 1) * 86400_000);
    for (const kind of ["s", "e"] as const) for (const key of await this.storage.list(`liq/${kind}/${old}/`)) await this.storage.delete(key);
  }

  async loadSamples(now: number): Promise<LiqSample[]> {
    const out: LiqSample[] = [];
    let days = 0;
    for (let d = WF_DAYS; d >= 0; d--) {
      const keys = await this.storage.list(`liq/s/${dayOf(now - d * 86400_000)}/`);
      if (keys.length) days++;
      for (const key of keys) for (const row of (await this.storage.getJSON<unknown[]>(key)) ?? []) {
        const s = unpackSample(row);
        if (s) out.push(s);
      }
    }
    this.st.counts.savedDays = days;
    return out.concat(this.sampleBuf);
  }

  async runWalkForward(): Promise<WalkForwardReport | null> {
    if (this.wfRunning) return null;
    this.wfRunning = true;
    try {
      const now = Date.now();
      const samples = await this.loadSamples(now);
      const rep = walkForward(samples, now);
      const st = this.st;
      st.wf = rep;
      if (rep.ready) {
        st.theta = rep.theta;
        st.model = fitModel(samples, rep.theta.improved, now);
        if (rep.promoted !== st.promoted) {
          st.log.push({ at: now, account: rep.promoted ? LIQ_IDS[rep.promoted] : "", text: rep.promoted ? `Promoted ${LIQ_NAMES[rep.promoted]}: its trades now copy to the Alpaca practice account.` : "No version beat fees on unseen days: nothing copies to Alpaca." });
          st.promoted = rep.promoted;
          st.promotedAt = now;
        }
      } else {
        // Until the first fair test, the model can still learn from what's recorded (it only ever makes the improved version stricter).
        st.model = fitModel(samples, st.theta.improved, now);
      }
      this.hooks.changed();
      return rep;
    } catch (e) {
      this.hooks.error("liquidation hunter walk-forward", e);
      return null;
    } finally {
      this.wfRunning = false;
    }
  }

  get running(): boolean {
    return this.wfRunning;
  }
}

/** Public summary for /status and the dashboard (paper balances of the two shadow accounts only). */
export function liqSummary(state: BotState): unknown {
  const st = state.liq;
  if (!st) return null;
  return {
    feed: st.feed ? { venue: st.feed.venue, ok: st.feed.ok, note: st.feed.note, liquidationsSeen: st.feed.liquidations, lastMessageAt: st.feed.lastMessageAt } : null,
    book: st.book,
    readings: st.counts.readings,
    liquidationsRecorded: st.counts.liquidations,
    fits: Object.fromEntries(Object.entries(st.fits).map(([c, f]) => [c, { nuPerHour: round(f.nu * 3600, 2), K: round(f.K, 5), c: f.c, p: f.p, branching: round(f.branching, 2), events: f.events }])),
    theta: st.theta,
    model: st.model ? { trainedOn: st.model.trainedOn, at: st.model.at } : null,
    promoted: st.promoted,
    walkForward: st.wf ? { ranAt: st.wf.ranAt, ready: st.wf.ready, note: st.wf.note, days: st.wf.days, rows: st.wf.rows } : null,
    accounts: Object.values(st.accounts).map((a) => ({ id: a.id, trades: a.trades.length, open: a.positions.length, netPnl: round(a.trades.reduce((s, t) => s + t.netPnl, 0), 2) })),
    horizonMin: { original: PARAMS.original.horizonMin, improved: PARAMS.improved.horizonMin },
  };
}
