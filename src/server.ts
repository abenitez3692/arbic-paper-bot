// Own-computer mode: runs the bot nonstop and serves the private dashboard at http://localhost:8080.
// Settings (all optional):
//   PORT       default 8080
//   DATA_DIR   where the ledger is saved, default ./data
//   RECAP_KEY  lets a scheduled job read recaps without logging in (sent in the X-Recap-Key header)
//   BAR_MINUTES  1 runs the quick accounts on 1-minute bars with a check every minute; default 5
//   PHONE_ACCESS  "off" turns off the Tailscale listener below; default on
// Phone access: if Tailscale is running on this computer, the dashboard is also served on its private
// Tailscale address (100.x.y.z), which only the owner's own signed-in devices can reach. Nothing is
// opened to the internet or to the local Wi-Fi.
// The dashboard password is chosen on the first visit and stored only as a salted hash.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { Bot } from "./bot.ts";
import { BAR_MINUTES } from "./config.ts";
import { FileStorage } from "./storage.ts";
import { handle, type Backend } from "./web.ts";

const PORT = Number(process.env.PORT ?? 8080);
const DATA_DIR = process.env.DATA_DIR ?? join(process.cwd(), "data");
const storage = new FileStorage(DATA_DIR);
const bot = new Bot(storage);

const backend: Backend = {
  host: "computer",
  checkEveryMinutes: BAR_MINUTES,
  storage,
  basePath: process.env.DASHBOARD_PATH ?? "",
  getState: async () => bot.state,
  withdraw: async (id, amount, note) => bot.withdraw(id, amount, note),
  requestJob: async (kind) => {
    if (kind === "backtest") {
      if (bot.backtestRunning) return { ok: false, message: "A backtest is already running." };
      void bot.runBacktest();
      return { ok: true, message: "Backtest started. It takes a few minutes." };
    }
    if (bot.learningRunning) return { ok: false, message: "Learning is already running." };
    void bot.runLearning();
    return { ok: true, message: "Learning started. Results appear in the learning log." };
  },
  runtime: () => ({ backtestRunning: bot.backtestRunning, learningRunning: bot.learningRunning }),
  ...(process.env.RECAP_KEY ? { recapKey: process.env.RECAP_KEY } : {}),
};

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  if (req.method === "POST") {
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 20_000) throw new Error("body too large");
      chunks.push(c as Buffer);
    }
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  return new Request(`http://localhost:${PORT}${req.url ?? "/"}`, {
    method: req.method ?? "GET",
    headers,
    ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
  });
}

await bot.start();
const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
  toRequest(req)
    .then((r) => handle(r, req.socket.remoteAddress ?? "unknown", backend))
    .then(async (out) => {
      const headers: Record<string, string> = {};
      out.headers.forEach((v, k) => (headers[k] = v));
      res.writeHead(out.status, headers);
      res.end(Buffer.from(await out.arrayBuffer()));
    })
    .catch((e: unknown) => {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "server error" }));
    });
};

const servers = new Map<string, Server>();
function listenOn(address: string, onReady: () => void): void {
  if (servers.has(address)) return;
  const s = createServer(onRequest);
  servers.set(address, s);
  s.on("error", (e) => {
    servers.delete(address);
    console.error(`Could not open the dashboard on ${address}: ${e.message}`);
  });
  s.listen(PORT, address, onReady);
}

/** Tailscale gives each signed-in device an address in 100.64.0.0/10. */
function tailscaleAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const [x, y] = a.address.split(".").map(Number);
      if (x === 100 && y !== undefined && y >= 64 && y <= 127) out.push(a.address);
    }
  }
  return out;
}

function phoneAccess(): void {
  if ((process.env.PHONE_ACCESS ?? "").toLowerCase() === "off") return;
  for (const ip of tailscaleAddresses()) {
    listenOn(ip, () => console.log(`Phone access on (Tailscale): http://${ip}:${PORT}  Open it in Safari on your phone with the Tailscale app on.`));
  }
}

listenOn("127.0.0.1", () => console.log(`Paper bot running. Dashboard: http://localhost:${PORT}`));
phoneAccess();
const phoneTimer = setInterval(phoneAccess, 60_000);
phoneTimer.unref();

const shutdown = async () => {
  clearInterval(phoneTimer);
  for (const srv of servers.values()) srv.close();
  await bot.stop();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
