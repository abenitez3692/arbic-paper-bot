// Small helpers shared by the Netlify functions.
import { randomBytes } from "node:crypto";
import type { Storage } from "./storage.ts";

/** The secret the scheduler sends to the worker. Made on first use, kept in private storage. */
export async function workerKey(storage: Storage): Promise<string> {
  const have = await storage.getJSON<{ key: string }>("worker-key");
  if (have?.key) return have.key;
  await storage.createJSON("worker-key", { key: randomBytes(32).toString("base64url") });
  const made = await storage.getJSON<{ key: string }>("worker-key");
  if (!made?.key) throw new Error("could not create the worker key");
  return made.key;
}

/** Runs `fn` only if no other run holds the lock; a lock older than `ttlMs` is treated as abandoned. */
export async function withLock(storage: Storage, ttlMs: number, fn: () => Promise<void>): Promise<boolean> {
  const existing = await storage.getJSON<{ until: number }>("lock");
  if (existing && existing.until > Date.now()) return false;
  if (existing) await storage.delete("lock");
  if (!(await storage.createJSON("lock", { until: Date.now() + ttlMs }))) return false;
  try {
    await fn();
  } finally {
    await storage.delete("lock");
  }
  return true;
}
