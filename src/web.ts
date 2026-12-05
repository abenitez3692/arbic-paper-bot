// The private dashboard (password login) and its JSON API, written once for both hosts:
// Netlify wraps it in a function, the own-computer server wraps it in node:http.
// The dashboard password is chosen by the owner on the first visit and stored only as a salted hash.
// The cookie-signing secret is generated on first use and kept in the bot's private storage.
import { createHmac, createHash, timingSafeEqual, randomBytes, scrypt as scryptCb } from "node:crypto";
import { promisify } from "node:util";
import { ACCOUNTS } from "./config.ts";
import { loadChart } from "./charts.ts";
import { recapAll, recapKeys, sinceStart, type Period } from "./recap.ts";
import { gradeAccount, rankGrades, SCALE, WEIGHTS, READINESS, MIN_GRADED_TRADES, EARLY_TRADES } from "./grade.ts";
import { equity, netProfit, totalWithdrawn, buyingPower } from "./engine.ts";
import { metrics } from "./backtest.ts";
import { RULES } from "./rules.ts";
import { LAB, labById } from "./lab.ts";
import { SIGNALS } from "./signals.ts";
import type { AccountState, BotState } from "./types.ts";
import type { Storage } from "./storage.ts";
import { PAGES } from "./pages.ts";
import { cryptoShiftWindow } from "./core.ts";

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

function accountView(a: AccountState, now: number, backtest: AccountState | null = null) {
  const cfg = ACCOUNTS.find((c) => c.id === a.id) ?? labById(a.id)?.cfg;
  const lab = labById(a.id);
  return {
    id: a.id,
    name: cfg?.name ?? a.id,
    market: cfg?.market ?? "crypto",
    strategy: lab ? `lab:${lab.sig.id}` : (cfg?.strategy ?? ""),
    universe: cfg?.universe ?? [],
    robinhoodNote: cfg?.robinhoodNote ?? "",
    mode: a.mode,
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
    grade: gradeAccount(a, now, a.mode === "live" ? backtest : null),
    positions: a.positions.map((p) => ({ ...p, lastPrice: a.lastPrices[p.option?.occ ?? p.symbol] ?? null })),
    trades: [...a.trades].reverse(),
    missed: [...a.missed].reverse(),
    cashFlows: [...a.cashFlows].reverse(),
    equityCurve: a.equityCurve,
    cryptoShift: cfg && !lab && cfg.market !== "crypto" ? shiftSummary(a, now) : null,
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
    if (url.searchParams.get("period") === "all") return json(200, { simulated: true, ...sinceStart(state.live, state.backtest, now) });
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
      accounts: rankGrades(ACCOUNTS.map((c) => src[c.id]).filter((a): a is AccountState => a != null).map((a) => accountView(a, now, state.backtest?.[a.id] ?? null))),
      lab: rankGrades(LAB.map((l) => labSrc[l.cfg.id]).filter((a): a is AccountState => a != null).map((a) => labSummary(a, now, state.labBacktest?.[a.id] ?? null))),
      gradingScale: { scale: SCALE, weights: WEIGHTS, readiness: READINESS, minGradedTrades: MIN_GRADED_TRADES, earlyTrades: EARLY_TRADES },
      labRanking: state.labRanking,
      strategies: STRATEGY_INFO,
      backtestMeta: state.backtestMeta,
      params: state.params,
      paramHistory: [...state.paramHistory].reverse(),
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
    const a = (mode === "live" ? state.lab : (state.labBacktest ?? {}))[id];
    if (!a) return json(404, { error: "not found" });
    return json(200, accountView(a, now, mode === "live" ? (state.labBacktest?.[id] ?? null) : null));
  }

  if (path === "/api/recap" && req.method === "GET") {
    const state = await backend.getState();
    if (url.searchParams.get("period") === "all") return json(200, { simulated: true, ...sinceStart(state.live, state.backtest, now) });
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
