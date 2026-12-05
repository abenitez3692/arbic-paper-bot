// Dev check only: renders the dashboard with sample paper data in a fake browser (jsdom) and reports script errors.
// Usage: node scripts/preview-dashboard.mts <path-to-jsdom-node_modules>
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { FileStorage } from "../src/storage.ts";
import { handle, type Backend } from "../src/web.ts";
import { emptyState, normalize, loadState, saveState } from "../src/store.ts";

const require = createRequire(process.argv[2] + "/");
const { JSDOM, VirtualConsole } = require("jsdom");

const storage = new FileStorage(mkdtempSync(join(tmpdir(), "pt-prev-")));
const now = Date.now();
const s = normalize(emptyState(now - 86400000), now - 86400000);
s.health.lastTickAt = now - 6 * 60000;
s.health.ticks = 40;
const fast = s.live["crypto-fast"]!;
fast.positions.push({ id: "p1", symbol: "PEPE-USD", market: "crypto", side: "long", qty: 1000000, entryPrice: 0.00002, entryTime: now - 40 * 60000, stop: 0.0000195, target: 0.0000212, initialRisk: 0.0000005, entryReason: "Practice mode (opened on your request, not by the normal rules): short-term turn", entryReadings: { "agent: risk": "1% of the account at risk" }, feesPaid: 0.05, borrowPaid: 0, lastBorrowAccrual: now, breakevenArmed: false, bestPrice: 0.00002, worstPrice: 0.00002, strategyId: "practice", lastPrice: 0.0000203 } as never);
fast.lastCheck = { at: now - 6 * 60000, mode: "normal", pricesOk: 12, pricesOf: 12, bars: 24, setups: 3, oneAway: 1, opened: 0, blocks: { relVolume: 5 }, note: "",
  coins: [{ symbol: "PEPE-USD", price: 0.0000203, relVol: 1.4, trend: "up", rsi: 71, vwapAtr: 2.1, verdict: "opened" }, { symbol: "SOL-USD", price: 140.2, relVol: 0.8, trend: "flat", rsi: 45, vwapAtr: -0.4, verdict: "relVolume" }, { symbol: "ETH-USD", price: 3100, relVol: 0.5, trend: "down", rsi: 33, vwapAtr: -1.6, verdict: "noVwapTest" }] } as never;
s.activity = [
  { id: 1, at: now - 6 * 60000, kind: "open", account: "Crypto Fast", title: "Opened long PEPE-USD at 0.00002000 · stop 0.00001950 · target 0.00002120", detail: "Practice mode", agents: { risk: "ok" } },
  { id: 2, at: now - 6 * 60000, kind: "close", account: "Crypto Fast", title: "Closed long SOL-USD at 141.00 · +$1.20", pnl: 1.2 },
  { id: 3, at: now - 6 * 60000, kind: "check", title: "Check 40: scanned 24 coin-bars across 1 accounts · no trade", lines: [{ account: "Crypto Fast", text: "24 coin-bars", opened: 0, bars: 24 }] },
];
s.agentBoard = { at: now - 6 * 60000, scanner: [{ symbol: "PEPE-USD", why: "volume 1.4x" }], trend: "Bitcoin is rising.", news: "Nothing severe.", risk: "1 open trade.", reviewer: "Keep current settings." };
await saveState(storage, s);

const backend: Backend = {
  host: "netlify", checkEveryMinutes: 15, storage, basePath: "/v",
  getState: () => loadState(storage, Date.now()),
  withdraw: async () => ({ ok: true, message: "" }), requestJob: async () => ({ ok: true, message: "" }),
  runtime: () => ({ backtestRunning: false, learningRunning: false }),
};
const go = (p: string, init?: RequestInit) => handle(new Request("http://x" + p, init), "1.1.1.1", backend);
const r = await go("/v/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=correct+horse+battery&confirm=correct+horse+battery" });
const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
const html = await (await go("/v/", { headers: { cookie } })).text();

const errors: string[] = [];
const vc = new VirtualConsole();
vc.on("jsdomError", (e: Error) => errors.push(String(e.stack || e)));
vc.on("error", (e: unknown) => errors.push(String(e)));
const dom = new JSDOM(html, { url: "http://x/v/", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
  beforeParse(w: any) {
    w.fetch = async (u: string) => {
      if (u.startsWith("/v/")) { const res = await go(u, { headers: { cookie } }); const t = await res.text(); return { ok: res.ok, status: res.status, json: async () => JSON.parse(t), text: async () => t }; }
      if (u.includes("/candles")) return { ok: true, status: 200, json: async () => Array.from({ length: 60 }, (_, i) => [Math.floor((now - i * 300000) / 1000), 0.0000199, 0.0000204, 0.00002, 0.0000202, 1]) };
      return { ok: true, status: 200, json: async () => ({ price: "0.0000204" }) };
    };
    w.WebSocket = class { readyState = 1; onopen: any; onmessage: any; constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ type: "ticker", product_id: "PEPE-USD", price: "0.0000205", open_24h: "0.0000190" }) }); }, 50); } send() {} close() {} };
    w.alert = () => {};
  } });
await new Promise((res) => setTimeout(res, 2500));
const d = dom.window.document;
const txt = (id: string) => (d.getElementById(id)?.textContent ?? "(missing)").replace(/\s+/g, " ").trim().slice(0, 220);
for (const id of ["pb-st", "tl", "feed", "board", "agents", "k-total", "k-open", "practice-note", "check-note", "bt-note"]) console.log(id.padEnd(14), "|", txt(id));
const order = [...d.querySelectorAll("main > *")].map((e: any) => e.id || e.className.split(" ")[0]);
console.log("main order:", order.join(" > "));
writeFileSync(join(tmpdir(), "dash-preview.html"), d.documentElement.outerHTML);
console.log(errors.length ? "ERRORS:\n" + errors.join("\n") : "no script errors");
dom.window.close();
process.exit(0);
