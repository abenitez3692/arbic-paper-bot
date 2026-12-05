// Own-computer mode: runs the bot nonstop and serves the private dashboard at http://localhost:8080.
// Settings (all optional):
//   PORT       default 8080
//   DATA_DIR   where the ledger is saved, default ./data
//   RECAP_KEY  lets a scheduled job read recaps without logging in (sent in the X-Recap-Key header)
//   BAR_MINUTES  1 runs the quick accounts on 1-minute bars with a check every minute; default 5
// The dashboard password is chosen on the first visit and stored only as a salted hash.
import { createServer, type IncomingMessage } from "node:http";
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
const server = createServer((req, res) => {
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
});
server.listen(PORT, "127.0.0.1", () => console.log(`Paper bot running. Dashboard: http://localhost:${PORT}`));

const shutdown = async () => {
  server.close();
  await bot.stop();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
