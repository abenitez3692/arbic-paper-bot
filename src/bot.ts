// Own-computer mode: the always-on paper bot.
//   - Every closed bar: the same tick() the Netlify version runs, so both make identical decisions.
//   - Between bars: live prices (Coinbase stream for crypto, stock quotes every 15 seconds) move
//     open positions and trigger stops and targets the moment they are touched.
//   - Every NEWCOIN_RECHECK_SEC seconds (default 15, 0 turns it off): the new-coin pipeline rechecks its open coins
//     and rescans listings, so its stops, ladder and rug guard react in seconds instead of at the next 15-minute check.
//     DexScreener's free limit is 60 requests a minute and one recheck uses about 6, so stay at 10 seconds or more.
//   - Once a day after the US close: back up the ledger, refresh the 30-day backtest, run learning.
// PAPER ONLY: nothing here can reach a broker or exchange account. All data is public and read-only.
import { BAR_MINUTES, ACCOUNTS, type AccountConfig } from "./config.ts";
import type { BotState, Readings } from "./types.ts";
import type { Storage } from "./storage.ts";
import { dexGet, stepNewCoins } from "./newcoins.ts";
import { loadState, saveState, dailyBackup } from "./store.ts";
import { collectCharts, saveCharts } from "./charts.ts";
import { closePosition, markPrice, equity } from "./engine.ts";
import { snapshot, type StepContext } from "./strategies.ts";
import { tick, dueJobs, runBacktest, runLearning, recordError, applyWithdraw, applyRequests, shiftConfig } from "./core.ts";
import { runSweep, sweepDue } from "./sweep.ts";
import { runRuleTest, ruleTestDue } from "./ruletest.ts";
import { snapshotPositions, syncAlpaca, type Snapshot } from "./alpaca.ts";
import { LiqHunter } from "./liqlive.ts";
import type { AccountState } from "./types.ts";
import { yahooQuote } from "./data.ts";
import { dayKey, inRegularSession, MIN } from "./time.ts";
import { indexAt } from "./series.ts";
import { round } from "./indicators.ts";

const STOCK_POLL_MS = 15_000;
const BAR_MS = BAR_MINUTES * MIN; // one check just after every bar closes: every minute with BAR_MINUTES=1
const BAR_GRACE_MS = 20_000; // wait 20s after a bar closes so the data source has finished it

export class Bot {
  state!: BotState;
  private readonly lastCtx = new Map<string, StepContext>();
  private ws: WebSocket | null = null;
  private wsBackoff = 1000;
  private readonly lastTickAt = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  private saveTimer: NodeJS.Timeout | null = null;
  private ticking = false;
  backtestRunning = false;
  learningRunning = false;
  liq: LiqHunter | null = null;
  /** One Alpaca practice sync at a time (the regular checks and the Liquidation Hunter both copy trades). */
  private alpacaChain: Promise<void> = Promise.resolve();
  readonly processStartedAt = Date.now();

  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
  }

  async start(): Promise<void> {
    const now = Date.now();
    this.state = await loadState(this.storage, now);
    const h = this.state.health;
    if (h.lastTickAt > 0) {
      h.restarts += 1;
      h.lastRestartAt = now;
    }
    await saveState(this.storage, this.state);
    // One check just after every quick bar closes (every 5 minutes, or every minute with BAR_MINUTES=1).
    const scheduleNext = () => {
      const t = Date.now();
      const wait = Math.floor(t / BAR_MS) * BAR_MS + BAR_MS + BAR_GRACE_MS - t;
      this.timers.push(
        setTimeout(() => {
          void this.check().finally(scheduleNext);
        }, wait),
      );
    };
    scheduleNext();
    this.timers.push(setInterval(() => void this.pollStocks(), STOCK_POLL_MS));
    const ncSec = Math.max(10, Number(process.env.NEWCOIN_RECHECK_SEC ?? 15));
    if (process.env.NEWCOIN_RECHECK_SEC !== "0") {
      let busy = false;
      this.timers.push(
        setInterval(() => {
          if (busy || this.ticking) return;
          busy = true;
          void stepNewCoins(this.state, Date.now(), dexGet)
            .then(() => this.schedule())
            .catch((e) => recordError(this.state, "new-coin recheck", e))
            .finally(() => (busy = false));
        }, ncSec * 1000),
      );
    }
    this.connectCrypto();
    // Liquidation Hunter (paper, shadow until a walk-forward test promotes it). LIQ_HUNTER=off turns it off.
    if (process.env.LIQ_HUNTER !== "off") {
      this.liq = new LiqHunter(this.state, this.storage, {
        copy: (before, accounts) => this.copyToAlpaca(before, accounts),
        changed: () => this.schedule(5000),
        error: (source, e) => recordError(this.state, source, e),
      });
      void this.liq.start().catch((e) => recordError(this.state, "liquidation hunter", e));
    }
    void this.check();
  }

  /** Sends changes to the Alpaca practice (paper) account, one sync at a time. */
  copyToAlpaca(before: Snapshot, accounts?: Record<string, AccountState>): Promise<void> {
    const run = this.alpacaChain.then(() =>
      syncAlpaca(this.state, before, Date.now(), undefined, accounts ?? this.state.live).catch((e) => recordError(this.state, "alpaca practice account", e)),
    );
    this.alpacaChain = run;
    return run;
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.ws?.close();
    await this.liq?.stop();
    await saveState(this.storage, this.state);
  }

  private schedule(delayMs = 3000): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void saveState(this.storage, this.state).catch((e) => recordError(this.state, "save", e));
    }, delayMs);
  }

  private async check(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      const asked = await applyRequests(this.storage, this.state, now);
      const before = snapshotPositions(this.state.live);
      await tick(this.state, now, (cfg, ctx) => this.lastCtx.set(cfg.id, ctx));
      await this.copyToAlpaca(before);
      await saveState(this.storage, this.state);
      await saveCharts(this.storage, collectCharts(this.lastCtx.values(), now)).catch((e) => recordError(this.state, "charts", e));
      await dailyBackup(this.storage, this.state, dayKey(now)).catch((e) => recordError(this.state, "backup", e));
      const due = dueJobs(this.state, now);
      if (sweepDue(this.state, now) && !this.backtestRunning) {
        this.backtestRunning = true;
        void runSweep(this.state, Date.now(), (id) => this.state.live[id]?.paramsVersion ?? 1)
          .then(() => saveState(this.storage, this.state))
          .catch((e) => recordError(this.state, "tuning sweep", e))
          .finally(() => (this.backtestRunning = false));
      } else if (ruleTestDue(this.state, now) && !this.backtestRunning) {
        this.backtestRunning = true;
        void runRuleTest(this.state, Date.now(), (id) => this.state.live[id]?.paramsVersion ?? 1)
          .then(() => saveState(this.storage, this.state))
          .catch((e) => recordError(this.state, "entry/exit rule test", e))
          .finally(() => (this.backtestRunning = false));
      } else if (due.backtest || asked.backtest) void this.runBacktest();
      if (due.learn || asked.learn) void this.runLearning();
    } catch (e) {
      recordError(this.state, "check", e);
    } finally {
      this.ticking = false;
    }
  }

  async runBacktest(): Promise<void> {
    if (this.backtestRunning) return;
    this.backtestRunning = true;
    try {
      await runBacktest(this.state, Date.now());
      await saveState(this.storage, this.state);
    } catch (e) {
      recordError(this.state, "backtest", e);
    } finally {
      this.backtestRunning = false;
    }
  }

  async runLearning(): Promise<string[]> {
    if (this.learningRunning) return ["Learning is already running."];
    this.learningRunning = true;
    try {
      const log = await runLearning(this.state, Date.now());
      await saveState(this.storage, this.state);
      return log;
    } finally {
      this.learningRunning = false;
    }
  }

  // ------------------------------------------------------------- live prices between bars

  /** Moves open positions to a live price and closes any whose stop or target was touched. */
  onPrice(symbol: string, price: number, source: string): void {
    if (!(price > 0)) return;
    const now = Date.now();
    let changed = false;
    for (const cfg of ACCOUNTS) {
      const a = this.state.live[cfg.id];
      if (!a) continue;
      const v = a.paramsVersion;
      for (const pos of [...a.positions]) {
        if (pos.symbol !== symbol || pos.option) continue;
        if (pos.market === "stock" && !inRegularSession(now)) continue;
        // A crypto trade held by a stock or options account (crypto shift) uses the Crypto Fast rules and fees.
        const pcfg = pos.market === "crypto" && cfg.market !== "crypto" ? shiftConfig(cfg) : cfg;
        markPrice(a, symbol, price);
        changed = true;
        const long = pos.side === "long";
        const readings = this.liveReadings(pcfg, symbol, price, source);
        if (long ? price <= pos.stop : price >= pos.stop) {
          const be = pos.breakevenArmed && Math.abs(pos.stop - pos.entryPrice) < pos.entryPrice * 1e-9;
          closePosition(pcfg, a, pos, price, "market", now, `${be ? "Breakeven stop" : "Stop-loss"} ${round(pos.stop, 6)} touched live at ${round(price, 6)} (${source})`, readings, v);
          continue;
        }
        if (pos.target != null && (long ? price >= pos.target : price <= pos.target)) {
          closePosition(pcfg, a, pos, pos.target, "limit", now, `Profit target ${round(pos.target, 6)} reached live (${source})`, readings, v);
          continue;
        }
        if ((pcfg.strategy === "vwap_intraday" || pcfg.strategy === "momentum_intraday") && !pos.breakevenArmed && pos.initialRisk > 0) {
          const fav = long ? price - pos.entryPrice : pos.entryPrice - price;
          if (fav >= pos.initialRisk) {
            pos.breakevenArmed = true;
            pos.stop = pos.entryPrice;
          }
        }
      }
    }
    if (changed) this.schedule(5000);
  }

  private liveReadings(cfg: AccountConfig, symbol: string, price: number, source: string): Readings {
    const ctx = this.lastCtx.get(cfg.id);
    const s = ctx?.series[symbol];
    const base: Readings = s ? snapshot(s, indexAt(s, Date.now())) : {};
    return { ...base, price: round(price, 6), priceSource: source };
  }

  private cryptoSymbols(): string[] {
    const set = new Set<string>();
    for (const c of ACCOUNTS) if (c.market === "crypto") for (const s of c.universe) set.add(s);
    return [...set];
  }

  /** Coinbase's public market-data stream (no login, no keys): every trade price, in real time. */
  private connectCrypto(): void {
    let ws: WebSocket;
    try {
      ws = new WebSocket("wss://ws-feed.exchange.coinbase.com");
    } catch (e) {
      recordError(this.state, "coinbase stream", e);
      setTimeout(() => this.connectCrypto(), this.wsBackoff);
      this.wsBackoff = Math.min(this.wsBackoff * 2, 60_000);
      return;
    }
    this.ws = ws;
    const feed = (ok: boolean, note: string) => (this.state.health.feeds["crypto live stream"] = { ok, at: Date.now(), note });
    ws.addEventListener("open", () => {
      this.wsBackoff = 1000;
      ws.send(JSON.stringify({ type: "subscribe", product_ids: this.cryptoSymbols(), channels: ["ticker"] }));
      feed(true, "Coinbase ticker connected");
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      let msg: { type?: string; product_id?: string; price?: string; message?: string };
      try {
        msg = JSON.parse(String(ev.data)) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === "error") {
        recordError(this.state, "coinbase stream", new Error(msg.message ?? "error"));
        return;
      }
      if (msg.type !== "ticker" || !msg.product_id || !msg.price) return;
      const now = Date.now();
      const last = this.lastTickAt.get(msg.product_id) ?? 0;
      if (now - last < 1000) return; // at most one check per coin per second
      this.lastTickAt.set(msg.product_id, now);
      feed(true, `last tick ${msg.product_id} ${msg.price}`);
      this.onPrice(msg.product_id, Number(msg.price), "Coinbase live");
    });
    const retry = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      feed(false, "disconnected, reconnecting");
      setTimeout(() => this.connectCrypto(), this.wsBackoff);
      this.wsBackoff = Math.min(this.wsBackoff * 2, 60_000);
    };
    ws.addEventListener("close", retry);
    // A failed connection fires "error" then "close" on its own; calling close() inside the
    // error handler re-fires "error" and loops. Only close sockets that are still open.
    ws.addEventListener("error", () => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else retry();
    });
  }

  /** Stock quotes every 15 seconds, only for symbols with an open paper position, only in market hours. */
  private async pollStocks(): Promise<void> {
    const now = Date.now();
    if (!inRegularSession(now)) return;
    const symbols = new Set<string>();
    for (const cfg of ACCOUNTS) {
      if (cfg.market !== "stock") continue;
      for (const p of this.state.live[cfg.id]?.positions ?? []) symbols.add(p.symbol);
    }
    for (const sym of symbols) {
      try {
        const q = await yahooQuote(sym);
        this.state.health.feeds["stock live quotes"] = { ok: true, at: Date.now(), note: `${sym} ${q.price}` };
        this.onPrice(sym, q.price, "Yahoo quote");
      } catch (e) {
        this.state.health.feeds["stock live quotes"] = { ok: false, at: Date.now(), note: `${sym}: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
  }

  // ------------------------------------------------------------- actions from the dashboard

  withdraw(accountId: string, amount: number, note: string): { ok: boolean; message: string } {
    const r = applyWithdraw(this.state, accountId, amount, note, Date.now());
    if (r.ok) this.schedule(500);
    return r;
  }

  totalEquity(): number {
    return Object.values(this.state.live).reduce((s, a) => s + equity(a), 0);
  }

  get uptimeMs(): number {
    return Date.now() - this.state.health.startedAt;
  }
}
