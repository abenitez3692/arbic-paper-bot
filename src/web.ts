// The private dashboard (password login) and its JSON API, written once for both hosts:
// Netlify wraps it in a function, the own-computer server wraps it in node:http.
// The dashboard password is chosen by the owner on the first visit and stored only as a salted hash.
// The cookie-signing secret is generated on first use and kept in the bot's private storage.
import { slippage } from "./alpaca.ts";
import { liqSummary } from "./liqlive.ts";
import { createHmac, createHash, timingSafeEqual, randomBytes, scrypt as scryptCb } from "node:crypto";
import { promisify } from "node:util";
import { ACCOUNTS } from "./config.ts";
import { loadChart } from "./charts.ts";
import { recapAll, recapKeys, sinceStart, type Period } from "./recap.ts";
import { gradeAccount, rankGrades, SCALE, WEIGHTS, READINESS, MIN_GRADED_TRADES, EARLY_TRADES } from "./grade.ts";
import { equity, netProfit, totalWithdrawn, buyingPower } from "./engine.ts";
import { metrics } from "./backtest.ts";
import { SHADOWS, shadowById, shadowCfg } from "./selective.ts";
import { vsMarket } from "./benchmark.ts";
import { provenWinRate } from "./grade.ts";
import type { Metrics } from "./types.ts";
import { RULES } from "./rules.ts";
import { LAB, labById } from "./lab.ts";
import { SIGNALS } from "./signals.ts";
import type { AccountState, BotState } from "./types.ts";
import type { Storage } from "./storage.ts";
import { PAGES } from "./pages.ts";
import { riskMatrix } from "./risk.ts";
import { ncEquity, ncRiskRows } from "./newcoins.ts";
import { cryptoShiftWindow } from "./core.ts";
import { PRACTICE, PRACTICE_ID, practiceActive } from "./practice.ts";

export interface Backend {
  host: "netlify" | "computer";
  /** How often the bot checks prices, in minutes (shown on the dashboard). */
  checkEveryMinutes: number;
  storage: Storage;
  getState(): Promise<BotState>;
  withdraw(accountId: string, amount: number, note: string): Promise<{ ok: boolean; message: string }>;
  requestJob(kind: "backtest" | "learn"): Promise<{ ok: boolean; message: string }>;
  runtime(state: BotState): { backtestRunning: boolean; learningRunning: boolean };
  /** Optional key that lets a scheduled job read recaps without logging in. */
  recapKey?: string;
  /** Secret address prefix, e.g. "/v-abc123". Everything outside it answers "Not found". Empty = served at the root. */
  basePath: string;
}

const COOKIE = "pt_session";
const SESSION_DAYS = 30;
const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

// ------------------------------------------------------------- secrets and password

async function sessionSecret(storage: Storage): Promise<string> {
  const have = await storage.getJSON<{ session: string }>("secrets");
  if (have?.session) return have.session;
  await storage.createJSON("secrets", { session: randomBytes(48).toString("base64url") });
  const made = await storage.getJSON<{ session: string }>("secrets");
  if (!made?.session) throw new Error("could not create the session secret");
  return made.session;
}

interface PassRecord {
  salt: string;
  hash: string;
}

async function setPassword(storage: Storage, pw: string): Promise<boolean> {
  const salt = randomBytes(16);
  const hash = await scrypt(pw, salt, 64);
  // createJSON: if two first visits race, only the first one sets the password.
  return storage.createJSON("dashboard-password", { salt: salt.toString("base64"), hash: hash.toString("base64") } satisfies PassRecord);
}

async function checkPassword(rec: PassRecord, pw: string): Promise<boolean> {
  const got = await scrypt(pw, Buffer.from(rec.salt, "base64"), 64);
  const want = Buffer.from(rec.hash, "base64");
  return got.length === want.length && timingSafeEqual(got, want);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const sign = (secret: string, value: string): string => createHmac("sha256", secret).update(value).digest("base64url");

function makeSession(secret: string): string {
  const exp = Date.now() + SESSION_DAYS * 86_400_000;
  const body = `${exp}.${randomBytes(8).toString("base64url")}`;
  return `${body}.${sign(secret, body)}`;
}

function cookieValue(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie") ?? "";
  const m = raw.split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}

function authed(req: Request, secret: string): boolean {
  const token = cookieValue(req, COOKIE);
  if (!token) return false;
  const i = token.lastIndexOf(".");
  if (i < 0) return false;
  const body = token.slice(0, i);
  if (!safeEqual(sign(secret, body), token.slice(i + 1))) return false;
  return Number(body.split(".")[0]) > Date.now();
}

// Failed sign-ins: 5 tries per 15 minutes per address, remembered in storage so every server instance agrees.
const throttleKey = (ip: string) => `throttle/${createHash("sha256").update(ip).digest("hex").slice(0, 16)}`;
async function throttled(storage: Storage, ip: string): Promise<boolean> {
  const a = await storage.getJSON<{ n: number; until: number }>(throttleKey(ip));
  return !!a && a.n >= 5 && a.until > Date.now();
}
async function failed(storage: Storage, ip: string): Promise<void> {
  const k = throttleKey(ip);
  const a = (await storage.getJSON<{ n: number; until: number }>(k)) ?? { n: 0, until: 0 };
  await storage.setJSON(k, { n: a.until > Date.now() ? a.n + 1 : 1, until: Date.now() + 15 * 60_000 });
}

// ------------------------------------------------------------- responses

const BASE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};
function send(status: number, body: string, type: string, extra: Record<string, string> = {}): Response {
  return new Response(status === 303 ? null : body, { status, headers: { ...BASE_HEADERS, "Content-Type": type, ...extra } });
}
const json = (status: number, data: unknown) => send(status, JSON.stringify(data), "application/json; charset=utf-8");
const notFound = () => send(404, "Not found", "text/plain; charset=utf-8");

// ------------------------------------------------------------- views

function cfgFor(id: string) {
  const sh = shadowById(id);
  return ACCOUNTS.find((c) => c.id === id) ?? labById(id)?.cfg ?? (sh ? shadowCfg(sh) : undefined);
}

function accountView(a: AccountState, now: number, backtest: AccountState | null = null, holdout: AccountState | null = null) {
  const cfg = cfgFor(a.id);
  const lab = labById(a.id);
  return {
    id: a.id,
    name: cfg?.name ?? a.id,
    market: cfg?.market ?? "crypto",
    strategy: lab ? `lab:${lab.sig.id}` : (cfg?.strategy ?? ""),
    universe: cfg?.universe ?? [],
    robinhoodNote: cfg?.robinhoodNote ?? "",
    mode: a.mode,
    lastCheck: a.lastCheck ?? null,
    startingBalance: a.startingBalance,
    equity: Math.round(equity(a) * 100) / 100,
    cash: Math.round(a.cash * 100) / 100,
    buyingPower: Math.round(buyingPower(a, now) * 100) / 100,
    netProfit: Math.round(netProfit(a) * 100) / 100,
    withdrawn: Math.round(totalWithdrawn(a) * 100) / 100,
    haltedReason: a.haltedReason,
    paramsVersion: a.paramsVersion,
    watchlist: a.watchlist,
    stats: metrics(a),
    grade: gradeAccount(a, now, a.mode === "live" ? backtest : null, { holdout: a.mode === "live" ? holdout : null, vs: a.mode === "live" && cfg ? vsMarket(cfg, a) : null }),
    positions: a.positions.map((p) => ({ ...p, lastPrice: a.lastPrices[p.option?.occ ?? p.symbol] ?? null })),
    trades: [...a.trades].reverse(),
    missed: [...a.missed].reverse(),
    cashFlows: [...a.cashFlows].reverse(),
    equityCurve: a.equityCurve,
    cryptoShift: cfg && !lab && !shadowById(a.id) && cfg.market !== "crypto" ? shiftSummary(a, now) : null,
  };
}

/** Results split by market for stock and options accounts that trade crypto while their market is closed. */
function shiftSummary(a: AccountState, now: number) {
  const crypto = a.trades.filter((t) => t.market === "crypto");
  const home = a.trades.filter((t) => t.market !== "crypto");
  const sum = (ts: typeof a.trades) => Math.round(ts.reduce((s, t) => s + t.netPnl, 0) * 100) / 100;
  return {
    active: cryptoShiftWindow(now, ACCOUNTS.find((c) => c.id === a.id)) || a.positions.some((p) => p.market === "crypto"),
    cryptoTrades: crypto.length,
    cryptoWins: crypto.filter((t) => t.netPnl > 0).length,
    cryptoNetPnl: sum(crypto),
    homeTrades: home.length,
    homeWins: home.filter((t) => t.netPnl > 0).length,
    homeNetPnl: sum(home),
  };
}

/** Lab accounts are summarized (no per-trade detail) to keep the page light; detail comes from /api/lab?id=. */
function labSummary(a: AccountState, now: number, backtest: AccountState | null = null) {
  const v = accountView(a, now, backtest);
  return { ...v, trades: v.trades.slice(0, 20), missed: [], equityCurve: v.equityCurve.filter((_, i, arr) => i % 4 === 0 || i === arr.length - 1) };
}

type Summary = Metrics & { provenWinRate: number };
const summarize = (a: AccountState | null | undefined): Summary | null => {
  if (!a) return null;
  const m = metrics(a);
  return { ...m, provenWinRate: provenWinRate(m.wins, m.trades) };
};

/** Win rate grouped by how many signals agreed when the trade opened (from trades that recorded it). */
function byAgreement(accounts: (AccountState | null | undefined)[]) {
  const groups: Record<string, { trades: number; wins: number; net: number }> = {};
  for (const a of accounts) {
    for (const t of a?.trades ?? []) {
      const k = String(t.entryReadings?.signalsAgree ?? "");
      if (!k) continue;
      const g = (groups[k] ??= { trades: 0, wins: 0, net: 0 });
      g.trades++;
      if (t.netPnl > 0) g.wins++;
      g.net += t.netPnl;
    }
  }
  return Object.entries(groups)
    .sort((x, y) => parseInt(y[0], 10) - parseInt(x[0], 10))
    .map(([agree, g]) => ({ agree, trades: g.trades, winRate: g.trades ? Math.round((g.wins / g.trades) * 1000) / 10 : 0, provenWinRate: provenWinRate(g.wins, g.trades), netPnl: Math.round(g.net * 100) / 100 }));
}

/** The high-selectivity test next to the normal fast account it copies: live paper run, 30-day test and fresh weeks. */
function selectiveView(state: BotState, now: number) {
  return SHADOWS.map((def) => {
    const cfg = shadowCfg(def);
    const base = ACCOUNTS.find((c) => c.id === def.baseId)!;
    const sh = state.shadow?.[def.id];
    return {
      id: def.id,
      baseId: def.baseId,
      name: cfg.name,
      baseName: base.name,
      live: { normal: summarize(state.live[def.baseId]), selective: summarize(sh) },
      backtest: { normal: summarize(state.backtest?.[def.baseId]), selective: summarize(state.shadowBacktest?.[def.id]) },
      fresh: { normal: summarize(state.holdout?.[def.baseId]), selective: summarize(state.shadowHoldout?.[def.id]) },
      byAgreement: byAgreement([state.live[def.baseId], state.backtest?.[def.baseId], state.holdout?.[def.baseId]]),
      account: sh ? accountView(sh, now, state.shadowBacktest?.[def.id] ?? null, state.shadowHoldout?.[def.id] ?? null) : null,
    };
  });
}

/** Quick accounts (minutes to hours) against the Control (longer holds), on profit after fees: live paper run and 30-day test. */
export function quickVsControl(state: BotState) {
  const side = (src: Record<string, AccountState> | null | undefined) => {
    const rows = ACCOUNTS.map((c) => {
      const a = src?.[c.id];
      if (!a) return null;
      const m = metrics(a);
      return { id: c.id, name: c.name, role: c.role, trades: m.trades, winRate: m.winRate, netPnl: Math.round(m.netPnl * 100) / 100, returnPct: a.startingBalance ? Math.round((m.netPnl / a.startingBalance) * 10000) / 100 : 0 };
    }).filter((r): r is NonNullable<typeof r> => r != null);
    const quick = rows.filter((r) => r.role === "quick");
    const control = rows.find((r) => r.role === "control") ?? null;
    const quickAvg = quick.length ? Math.round((quick.reduce((s, r) => s + r.netPnl, 0) / quick.length) * 100) / 100 : null;
    const leader = control && quickAvg != null && (quick.some((r) => r.trades > 0) || control.trades > 0) ? (control.netPnl > quickAvg ? "control" : control.netPnl < quickAvg ? "quick" : "tied") : null;
    return { quick, control, quickAvgNetPnl: quickAvg, leader };
  };
  return { live: side(state.live), backtest: side(state.backtest) };
}

const STRATEGY_INFO = SIGNALS.map((s) => ({ id: s.id, name: s.name, summary: s.summary, source: s.source, license: s.license, use: s.use, markets: s.markets }));

// ------------------------------------------------------------- routes

export async function handle(req: Request, ip: string, backend: Backend): Promise<Response> {
  const url = new URL(req.url);
  const base = backend.basePath.replace(/\/+$/, "");
  if (base && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return notFound();
  const path = url.pathname.slice(base.length) || "/";
  const now = Date.now();
  const storage = backend.storage;
  const html = (body: string) => send(200, body.replaceAll("{{BASE}}", base), "text/html; charset=utf-8");
  const redirect = (to: string, extra: Record<string, string> = {}) => send(303, "", "text/plain", { Location: `${base}${to}`, ...extra });
  const cookiePath = base || "/";

  if (path === "/healthz") {
    const state = await backend.getState();
    return json(200, { ok: true, lastCheck: state.health.lastTickAt });
  }

  // Public, no balances: lets anyone (including Claude) confirm the bot is alive and pulling live prices.
  if (path === "/status") {
    const state = await backend.getState();
    const h = state.health;
    const prices: Record<string, number> = {};
    for (const a of Object.values(state.live)) for (const [k, v] of Object.entries(a.lastPrices)) if (/^[A-Z0-9-]{1,10}$/.test(k)) prices[k] = v;
    return json(200, {
      simulated: true,
      host: backend.host,
      checkEveryMinutes: backend.checkEveryMinutes,
      lastCheck: h.lastTickAt ? new Date(h.lastTickAt).toISOString() : null,
      checks: h.ticks,
      runningSinceHours: Math.round((now - h.startedAt) / 36e5),
      feeds: h.feeds,
      prices,
      // What each account's last check saw (counts and readings only, no balances).
      accounts: ACCOUNTS.map((c) => {
        const lc = state.live[c.id]?.lastCheck;
        const bt = state.backtest?.[c.id];
        return { id: c.id, lastCheck: lc ?? null, backtestTrades30d: bt ? bt.trades.length : null };
      }),
      ruleTest: state.ruleTest
        ? {
            ranAt: state.ruleTest.ranAt,
            version: state.ruleTest.version,
            accounts: state.ruleTest.accounts.map((a) => ({
              accountId: a.accountId,
              kept: a.kept,
              start: { recent: a.start.recent.netPnl, unseen: a.start.unseen.netPnl },
              end: { recent: a.end.recent.netPnl, unseen: a.end.unseen.netPnl },
              rows: a.rows.map((r) => ({ rule: r.rule, verdict: r.verdict, unseen: r.unseen ? [r.unseen.netPnl, r.unseen.trades, r.unseen.winRate] : null, recent: r.recent ? [r.recent.netPnl, r.recent.trades, r.recent.winRate] : null, base: [r.base.unseen.netPnl, r.base.unseen.trades, r.base.recent.netPnl, r.base.recent.trades] })),
            })),
            lab: state.ruleTest.lab ? { verdict: state.ruleTest.lab.verdict, why: state.ruleTest.lab.why } : null,
            note: state.ruleTest.note,
          }
        : null,
      sweep: state.sweep
        ? {
            ranAt: state.sweep.ranAt,
            note: state.sweep.note,
            accounts: state.sweep.accounts.map((x) => ({
              accountId: x.accountId,
              chosen: x.chosen,
              promoted: x.promoted,
              why: x.why,
              rows: x.rows.map((r) => ({ label: r.label, current: r.current, trades30d: r.recent.trades, winRate30d: r.recent.winRate, net30d: r.recent.netPnl, tradesFresh: r.fresh?.trades ?? null, netFresh: r.fresh?.netPnl ?? null })),
            })),
          }
        : null,
      // Public summary only: no balances.
      alpacaPractice: { connected: state.alpaca?.connected ?? false, note: state.alpaca?.note ?? "No Alpaca practice keys yet.", ordersCopied: state.alpaca?.orders.length ?? 0, fillGap: slippage(state.alpaca) },
      practiceMode: practiceSummary(state, now),
      liquidationHunter: liqSummary(state),
      stockMovers: state.movers ? { at: state.movers.at, source: state.movers.source, symbols: state.movers.movers.map((m) => m.symbol), notes: state.movers.notes } : null,
    });
  }

  const passRec = await storage.getJSON<PassRecord>("dashboard-password");

  if (path === "/login" && req.method === "GET") return html(passRec ? PAGES.login : PAGES.setup);
  if (path === "/login" && req.method === "POST") {
    if (await throttled(storage, ip)) return send(429, "Too many tries. Wait 15 minutes.", "text/plain; charset=utf-8");
    const text = await req.text();
    if (text.length > 10_000) return send(413, "Too large", "text/plain");
    const form = new URLSearchParams(text);
    const pw = form.get("password") ?? "";
    if (!passRec) {
      // First visit: the owner chooses the password.
      if (pw.length < 10 || pw !== (form.get("confirm") ?? "")) return redirect("/login?weak=1");
      if (!(await setPassword(storage, pw))) return redirect("/login");
    } else if (!(await checkPassword(passRec, pw))) {
      await failed(storage, ip);
      return redirect("/login?wrong=1");
    }
    await storage.delete(throttleKey(ip));
    const secure = url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https" ? "; Secure" : "";
    const secret = await sessionSecret(storage);
    return redirect("/", { "Set-Cookie": `${COOKIE}=${encodeURIComponent(makeSession(secret))}; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=${SESSION_DAYS * 86400}${secure}` });
  }
  if (path === "/logout") return redirect("/login", { "Set-Cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=0` });

  // Recaps for a scheduled job: key in the X-Recap-Key header.
  if (path === "/api/recap" && backend.recapKey && safeEqual(req.headers.get("x-recap-key") ?? "", backend.recapKey)) {
    const state = await backend.getState();
    if (url.searchParams.get("period") === "all") return json(200, { simulated: true, ...sinceStart(state.live, state.backtest, now, state.holdout ?? null) });
    const period: Period = url.searchParams.get("period") === "weekly" ? "weekly" : "daily";
    return json(200, { simulated: true, ...recapAll(state.live, period, now, url.searchParams.get("key") ?? undefined) });
  }

  const secret = await sessionSecret(storage);
  if (!passRec || !authed(req, secret)) {
    if (path.startsWith("/api/")) return json(401, { error: "login required" });
    return redirect("/login");
  }

  if ((path === "/" || path === "/dashboard") && req.method === "GET") return html(PAGES.dashboard);

  if (path === "/api/state" && req.method === "GET") {
    const state = await backend.getState();
    const mode = url.searchParams.get("mode") === "backtest" ? "backtest" : "live";
    const src = mode === "live" ? state.live : (state.backtest ?? {});
    const labSrc = mode === "live" ? state.lab : (state.labBacktest ?? {});
    const h = state.health;
    return json(200, {
      simulated: true,
      mode,
      now,
      host: backend.host,
      checkEveryMinutes: backend.checkEveryMinutes,
      accounts: rankGrades(ACCOUNTS.map((c) => src[c.id]).filter((a): a is AccountState => a != null).map((a) => accountView(a, now, state.backtest?.[a.id] ?? null, state.holdout?.[a.id] ?? null))),
      lab: rankGrades(LAB.map((l) => labSrc[l.cfg.id]).filter((a): a is AccountState => a != null).map((a) => labSummary(a, now, state.labBacktest?.[a.id] ?? null))),
      gradingScale: { scale: SCALE, weights: WEIGHTS, readiness: READINESS, minGradedTrades: MIN_GRADED_TRADES, earlyTrades: EARLY_TRADES },
      labRanking: state.labRanking,
      strategies: STRATEGY_INFO,
      backtestMeta: state.backtestMeta,
      holdoutMeta: state.holdoutMeta ?? null,
      selective: mode === "live" ? selectiveView(state, now) : [],
      quickVsControl: quickVsControl(state),
      params: state.params,
      paramHistory: [...state.paramHistory].reverse(),
      sweep: state.sweep ?? null,
      ruleTest: state.ruleTest ?? null,
      labRules: state.labRules ?? null,
      intel: state.intel ?? null,
      movers: state.movers ?? null,
      activity: mode === "live" ? (state.activity ?? []).slice(-150) : [],
      agentBoard: mode === "live" ? state.agentBoard ?? null : null,
      mutations: [...(state.mutations ?? [])].slice(-60).reverse(),
      desk: mode === "live" ? state.desk ?? null : null,
      riskMatrix: mode === "live" ? [...riskMatrix(state, (a, p) => a.lastPrices[p.option?.occ ?? p.symbol] ?? p.entryPrice), ...ncRiskRows(state.newcoins)] : [],
      newcoins: mode === "live" && state.newcoins ? newCoinView(state.newcoins) : null,
      practice: practiceSummary(state, Date.now()),
      alpaca: state.alpaca ? { ...state.alpaca, links: Object.keys(state.alpaca.links).length, slippage: slippage(state.alpaca) } : null,
      liq: mode === "live" && state.liq ? { ...(liqSummary(state) as object), log: [...state.liq.log].reverse().slice(0, 25), latest: state.liq.latest, trades: Object.values(state.liq.accounts).flatMap((a) => a.trades).sort((x, y) => y.exitTime - x.exitTime).slice(0, 30), positions: Object.values(state.liq.accounts).flatMap((a) => a.positions) } : null,
      requestLog: state.requestLog,
      health: { ...h, uptimeMs: now - h.startedAt, ...backend.runtime(state) },
      rules: RULES,
    });
  }

  if (path === "/api/chart" && req.method === "GET") {
    const sym = (url.searchParams.get("symbol") ?? "").slice(0, 24);
    if (!/^[A-Z0-9.^=-]+$/.test(sym)) return json(400, { error: "bad symbol" });
    return json(200, { simulated: true, chart: await loadChart(storage, sym) });
  }

  if (path === "/api/lab" && req.method === "GET") {
    const state = await backend.getState();
    const id = url.searchParams.get("id") ?? "";
    const mode = url.searchParams.get("mode") === "backtest" ? "backtest" : "live";
    const sh = shadowById(id);
    if (sh) {
      const a = mode === "live" ? state.shadow?.[id] : state.shadowBacktest?.[id];
      if (!a) return json(404, { error: "not found" });
      return json(200, accountView(a, now, mode === "live" ? (state.shadowBacktest?.[id] ?? null) : null, mode === "live" ? (state.shadowHoldout?.[id] ?? null) : null));
    }
    const a = (mode === "live" ? state.lab : (state.labBacktest ?? {}))[id];
    if (!a) return json(404, { error: "not found" });
    return json(200, accountView(a, now, mode === "live" ? (state.labBacktest?.[id] ?? null) : null));
  }

  if (path === "/api/recap" && req.method === "GET") {
    const state = await backend.getState();
    if (url.searchParams.get("period") === "all") return json(200, { simulated: true, ...sinceStart(state.live, state.backtest, now, state.holdout ?? null) });
    const period: Period = url.searchParams.get("period") === "weekly" ? "weekly" : "daily";
    const mode = url.searchParams.get("mode") === "backtest" ? "backtest" : "live";
    const src = mode === "live" ? state.live : (state.backtest ?? {});
    return json(200, { ...recapAll(src, period, now, url.searchParams.get("key") ?? undefined), keys: recapKeys(src, period) });
  }

  // State-changing calls need the dashboard's own header (blocks cross-site form posts).
  if (req.method === "POST" && req.headers.get("x-requested-with") !== "dashboard") return json(403, { error: "bad request" });

  if (path === "/api/withdraw" && req.method === "POST") {
    const text = await req.text();
    if (text.length > 10_000) return json(413, { error: "too large" });
    const body = JSON.parse(text) as { accountId?: string; amount?: number; note?: string };
    return json(200, await backend.withdraw(String(body.accountId ?? ""), Number(body.amount), String(body.note ?? "").slice(0, 120)));
  }
  if (path === "/api/backtest" && req.method === "POST") return json(200, await backend.requestJob("backtest"));
  if (path === "/api/learn" && req.method === "POST") return json(200, await backend.requestJob("learn"));

  return json(404, { error: "not found" });
}

/** Practice mode for the status page and dashboard: prices and times only, no balances or sizes. */
function practiceSummary(state: BotState, now: number) {
  const a = state.live[PRACTICE.accountId];
  const name = ACCOUNTS.find((c) => c.id === PRACTICE.accountId)?.name ?? PRACTICE.accountId;
  return {
    on: practiceActive(PRACTICE.accountId, now),
    account: name,
    from: new Date(PRACTICE.from).toISOString(),
    until: new Date(PRACTICE.until).toISOString(),
    note: state.health.feeds["practice mode"]?.note ?? null,
    open: (a?.positions ?? []).filter((p) => p.strategyId === PRACTICE_ID).map((p) => ({ symbol: p.symbol, side: p.side, openedAt: new Date(p.entryTime).toISOString(), entry: p.entryPrice, stop: p.stop, target: p.target ?? null, partialTaken: !!p.partialTaken })),
    closed: (a?.trades ?? []).filter((t) => t.strategyId === PRACTICE_ID).map((t) => ({ symbol: t.symbol, openedAt: new Date(t.entryTime).toISOString(), closedAt: new Date(t.exitTime).toISOString(), entry: t.entryPrice, exit: t.exitPrice, why: t.exitReason })),
  };
}

function newCoinView(b: NonNullable<BotState["newcoins"]>) {
  const eq = ncEquity(b);
  return {
    startingBalance: b.startingBalance,
    cash: b.cash,
    equity: eq,
    netPnl: eq - b.startingBalance,
    positions: b.positions,
    trades: [...b.trades].slice(-50).reverse(),
    wins: b.trades.filter((t) => t.netPnl > 0).length,
    losses: b.trades.filter((t) => t.netPnl <= 0).length,
    equityCurve: b.equityCurve.slice(-300),
    funnel: b.funnel,
    totals: b.totals,
    lastRunAt: b.lastRunAt,
  };
}
