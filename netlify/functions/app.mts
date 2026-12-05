// The private dashboard and its API on Netlify. Reads the ledger; changes are queued for the worker.
import type { Config, Context } from "@netlify/functions";
import { BlobStorage } from "../../src/blob-storage.ts";
import { loadState } from "../../src/store.ts";
import { queueRequest } from "../../src/core.ts";
import { handle, type Backend } from "../../src/web.ts";

const storage = new BlobStorage();

const backend: Backend = {
  host: "netlify",
  checkEveryMinutes: 15,
  storage,
  // The secret address. Set as a Netlify environment variable so it is never in the code.
  basePath: Netlify.env.get("DASHBOARD_PATH") ?? "/__not-configured__",
  getState: () => loadState(storage, Date.now()),
  withdraw: async (accountId, amount, note) => {
    if (!(amount > 0)) return { ok: false, message: "Enter an amount above $0." };
    await queueRequest(storage, { kind: "withdraw", at: Date.now(), accountId, amount, note });
    return { ok: true, message: "Withdrawal queued. The bot applies it at its next check, within 15 minutes, if the cash is settled and free." };
  },
  requestJob: async (kind) => {
    await queueRequest(storage, { kind, at: Date.now() });
    return { ok: true, message: kind === "backtest" ? "Backtest re-run queued for the next check (within 15 minutes)." : "Learning run queued for the next check (within 15 minutes)." };
  },
  runtime: () => ({ backtestRunning: false, learningRunning: false }),
  ...(Netlify.env.get("RECAP_KEY") ? { recapKey: Netlify.env.get("RECAP_KEY")! } : {}),
};

export default async (req: Request, context: Context) => handle(req, context.ip ?? "unknown", backend);

export const config: Config = {
  path: "/*",
  excludedPath: ["/internal/*"],
  preferStatic: true,
};
