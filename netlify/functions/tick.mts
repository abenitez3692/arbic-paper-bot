// Every 15 minutes: wake the worker. Scheduled functions may only run 30 seconds, so the real work
// happens in the background worker (up to 15 minutes). The worker only accepts calls carrying a
// secret key kept in the bot's private storage, so nobody else can trigger it.
import type { Config, Context } from "@netlify/functions";
import { BlobStorage } from "../../src/blob-storage.ts";
import { workerKey } from "../../src/netlify-shared.ts";

export default async (_req: Request, context: Context) => {
  const key = await workerKey(new BlobStorage());
  const base = context.site?.url ?? Netlify.env.get("URL") ?? "";
  const res = await fetch(new URL("/internal/work", base), { method: "POST", headers: { "x-worker-key": key } });
  console.log(`worker wake: HTTP ${res.status}`);
};

export const config: Config = {
  schedule: "*/15 * * * *", // every 15 minutes, around the clock (UTC; the interval is the same in every time zone)
};
