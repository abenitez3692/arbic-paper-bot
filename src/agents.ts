// The agent team. Each agent has one job and writes its verdict, in plain English, onto every trade
// and every skipped setup, so the dashboard shows the logic behind each decision.
//
//   Scanner   ranks the coins every check by unusual volume and the size of the move, and the
//             strategies look at the strongest first (with a cap of 2 open trades, order matters).
//   News      reads free crypto headlines (CoinDesk and Cointelegraph RSS) and the free Crypto Fear &
//             Greed index. It blocks new longs on a coin with a hack, exploit, delisting or insolvency
//             headline in the last 6 hours. Everything else it reports, it doesn't trade on: there is no
//             free history of headlines to test a news rule on, and untested rules don't go live.
//   Trend     reads the bigger picture: Bitcoin's direction (the crypto market's leader) and the
//             coin's own 4-hour trend.
//   Risk      explains the size: how much is at risk, and what cut it (volatility, a losing streak).
//   Reviewer  the tuning sweep and the daily learning loop (src/sweep.ts, src/learn.ts): grades every
//             trade and skipped setup, re-tests the rules every 6 hours, promotes only what wins on
//             unseen weeks. Its verdict on a trade names the settings version and where it came from.
//
// All data here is free and needs no key. Paper only: nothing here can place an order.
import type { BotState, Readings, Side } from "./types.ts";
import type { Series } from "./series.ts";
import { round } from "./indicators.ts";

export interface Headline {
  title: string;
  at: number;
  source: string;
  coins: string[];
  tone: "good" | "bad" | "neutral";
  severe: boolean;
}

export interface Intel {
  at: number;
  fearGreed: { value: number; label: string } | null;
  headlines: Headline[];
  notes: string[];
}

const REFRESH_MS = 30 * 60_000;
const SEVERE_WINDOW_MS = 6 * 3_600_000;
const UA = "Mozilla/5.0 (compatible; paper-trading-bot)";

const COIN_NAMES: Record<string, string[]> = {
  "BTC-USD": ["bitcoin", "btc"],
  "ETH-USD": ["ethereum", "ether", "eth"],
  "SOL-USD": ["solana", "sol"],
  "XRP-USD": ["xrp", "ripple"],
  "DOGE-USD": ["dogecoin", "doge"],
  "ADA-USD": ["cardano", "ada"],
  "AVAX-USD": ["avalanche", "avax"],
  "LINK-USD": ["chainlink", "link token"],
  "LTC-USD": ["litecoin", "ltc"],
  "BCH-USD": ["bitcoin cash", "bch"],
  "DOT-USD": ["polkadot", "dot"],
  "UNI-USD": ["uniswap", "uni token"],
  "AAVE-USD": ["aave"],
  "SHIB-USD": ["shiba inu", "shib"],
  "PEPE-USD": ["pepe"],
};

const SEVERE = /\b(hack(ed|s)?|exploit(ed|s)?|drain(ed|s)?|delist(ed|s|ing)?|insolven(t|cy)|bankrupt(cy)?|rug ?pull|halts? withdrawals)\b/i;
const BAD = /\b(plunge|plunges|crash|crashes|tumble|slump|sell-?off|liquidat|lawsuit|sues|charges|ban|outflow|bearish|fear|drop|falls|slides)\w*/i;
const GOOD = /\b(surge|surges|rall(y|ies)|soar|jumps?|record high|all-time high|inflow|approv|bullish|breakout|gains?|climbs?|rises?)\w*/i;

export function coinsIn(title: string): string[] {
  const t = ` ${title.toLowerCase()} `;
  const out: string[] = [];
  for (const [sym, names] of Object.entries(COIN_NAMES)) {
    if (names.some((n) => new RegExp(`[^a-z]${n.replace(/ /g, "\\s")}[^a-z]`).test(t))) out.push(sym);
  }
  // "Bitcoin Cash" is not Bitcoin.
  if (out.includes("BCH-USD") && !/bitcoin(?!\s*cash)/i.test(title) && !/\bbtc\b/i.test(title)) return out.filter((s) => s !== "BTC-USD");
  return out;
}

export function toneOf(title: string): { tone: Headline["tone"]; severe: boolean } {
  const severe = SEVERE.test(title);
  const bad = severe || BAD.test(title);
  const good = GOOD.test(title);
  return { tone: bad && !good ? "bad" : good && !bad ? "good" : "neutral", severe };
}

export function parseRss(xml: string, source: string): Headline[] {
  const out: Headline[] = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/g)) {
    const item = m[0];
    const title = decode((/<title>([\s\S]*?)<\/title>/.exec(item)?.[1] ?? "").replace(/<!\[CDATA\[|\]\]>/g, "").trim());
    const date = Date.parse((/<pubDate>([\s\S]*?)<\/pubDate>/.exec(item)?.[1] ?? "").trim());
    if (!title || !Number.isFinite(date)) continue;
    const { tone, severe } = toneOf(title);
    out.push({ title: title.slice(0, 200), at: date, source, coins: coinsIn(title), tone, severe });
  }
  return out;
}

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&#8217;|&#039;|&apos;/g, "'").replace(/&quot;|&#8220;|&#8221;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");

async function getText(url: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

const FEEDS: { name: string; url: string }[] = [
  { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { name: "Cointelegraph", url: "https://cointelegraph.com/rss" },
];

/** Refreshes the news agent's reading (every 30 minutes). Failures are noted, never fatal. */
export async function refreshIntel(state: BotState, now: number): Promise<void> {
  if (state.intel && now - state.intel.at < REFRESH_MS) return;
  const notes: string[] = [];
  let fearGreed: Intel["fearGreed"] = state.intel?.fearGreed ?? null;
  try {
    const j = JSON.parse(await getText("https://api.alternative.me/fng/?limit=1")) as { data?: { value: string; value_classification: string }[] };
    const d = j.data?.[0];
    if (d) fearGreed = { value: Number(d.value), label: d.value_classification };
  } catch (e) {
    notes.push(`Fear & Greed: ${e instanceof Error ? e.message : String(e)}`);
  }
  const headlines: Headline[] = [];
  for (const f of FEEDS) {
    try {
      headlines.push(...parseRss(await getText(f.url), f.name));
    } catch (e) {
      notes.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const keep = headlines.filter((h) => now - h.at < 24 * 3_600_000).sort((a, b) => b.at - a.at).slice(0, 60);
  state.intel = { at: now, fearGreed, headlines: keep.length || !state.intel ? keep : state.intel.headlines, notes };
}

// ---------------------------------------------------------------- verdicts

/** Scanner score: unusual volume times the size of the last hour's move in ATRs. Higher = look first. */
export function scanScore(s: Series | undefined, i: number): number {
  if (!s || i < 12) return 0;
  const rv = s.relVol[i]!, at = s.atr14[i]!, c = s.close[i]!, c12 = s.close[i - 12]!;
  if (!(at > 0) || !Number.isFinite(rv) || !Number.isFinite(c12)) return 0;
  return rv * Math.abs(c - c12) / at;
}

/** Orders symbols strongest first and remembers each one's rank for the scanner's verdict. */
export function scanOrder(symbols: string[], series: Record<string, Series>, at: (s: Series | undefined) => number): { order: string[]; rank: Map<string, string> } {
  const scored = symbols.map((sym) => {
    const s = series[sym];
    const i = at(s);
    const sc = scanScore(s, i);
    const rv = s && i >= 0 ? s.relVol[i]! : Number.NaN;
    const move = s && i >= 12 && s.atr14[i]! > 0 ? (s.close[i]! - s.close[i - 12]!) / s.atr14[i]! : Number.NaN;
    return { sym, sc, rv, move };
  });
  scored.sort((a, b) => b.sc - a.sc);
  const rank = new Map<string, string>();
  scored.forEach((x, k) =>
    rank.set(x.sym, `Ranked ${k + 1} of ${scored.length}: volume ${Number.isFinite(x.rv) ? x.rv.toFixed(1) : "?"}x average, moved ${Number.isFinite(x.move) ? `${x.move >= 0 ? "+" : ""}${x.move.toFixed(1)}` : "?"} ATR in the last hour.`),
  );
  return { order: scored.map((x) => x.sym), rank };
}

/** The news agent's verdict for one coin and side; `block` is set only for a severe headline against a long. */
export function newsVerdict(intel: Intel | null | undefined, sym: string, side: Side, t: number): { text: string; block: string | null } {
  if (!intel || t - intel.at > 2 * 3_600_000) return { text: "No fresh news reading (news is only read in the live run).", block: null };
  const mine = intel.headlines.filter((h) => h.coins.includes(sym) && t - h.at < SEVERE_WINDOW_MS && h.at <= t);
  const severe = mine.find((h) => h.severe);
  const fg = intel.fearGreed ? ` Crypto Fear & Greed ${intel.fearGreed.value} (${intel.fearGreed.label}).` : "";
  if (severe && side === "long") return { text: `Blocked: "${severe.title}" (${severe.source}).${fg}`, block: "newsAgainst" };
  if (!mine.length) return { text: `No headlines on this coin in the last 6 hours.${fg}`, block: null };
  const good = mine.filter((h) => h.tone === "good").length, bad = mine.filter((h) => h.tone === "bad").length;
  return { text: `${mine.length} headline(s) in 6 hours, ${good} positive, ${bad} negative. Latest: "${mine[0]!.title}".${fg}`, block: null };
}

/** The trend agent: Bitcoin's 4-hour direction and the coin's own. */
export function trendVerdict(s: Series, i: number, btc: Series | undefined, btcI: number): string {
  const dir = (x: Series | undefined, k: number) => {
    if (!x || k < 48) return "unknown";
    const now = x.close[k]!, then = x.close[k - 48]!;
    const pct = (now / then - 1) * 100;
    return `${pct >= 0.3 ? "up" : pct <= -0.3 ? "down" : "flat"} (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% in 4 hours)`;
  };
  return `Bitcoin ${dir(btc, btcI)}; this coin ${dir(s, i)}.`;
}

export function riskVerdict(price: number, stop: number, qty: number, equity: number, scale: number): string {
  const atRisk = Math.abs(price - stop) * qty;
  const pct = equity > 0 ? (atRisk / equity) * 100 : 0;
  return `Risking $${atRisk.toFixed(2)} (${pct.toFixed(1)}% of the account) to the stop${scale < 0.999 ? `; size cut to ${Math.round(scale * 100)}% for volatility or a losing streak` : ""}.`;
}

export function reviewerVerdict(state: BotState | undefined, accountId: string, version: number): string {
  const last = state?.paramHistory.findLast((c) => c.accountId === accountId && c.adopted);
  if (!last) return `Settings v${version}: the starting rules; the tuning sweep re-tests them every 6 hours.`;
  return `Settings v${version}, from ${last.reason.startsWith("Tuning sweep") ? "the tuning sweep" : "the daily learning loop"} on ${new Date(last.time).toISOString().slice(0, 16).replace("T", " ")} UTC.`;
}

/** Writes the team's verdicts onto a trade's readings under "agent: …" keys (shown as one block on the dashboard). */
export function stamp(r: Readings, v: { scanner?: string; news?: string; trend?: string; risk?: string; reviewer?: string }): void {
  if (v.scanner) r["agent: Scanner"] = v.scanner;
  if (v.trend) r["agent: Trend"] = v.trend;
  if (v.news) r["agent: News"] = v.news;
  if (v.risk) r["agent: Risk"] = v.risk;
  if (v.reviewer) r["agent: Reviewer"] = v.reviewer;
}

