// Netlify Blobs backend for the paper ledger. Private: only this project's own functions can read it.
import { getStore } from "@netlify/blobs";
import type { Storage } from "./storage.ts";

export class BlobStorage implements Storage {
  // Opened fresh on every call: Netlify hands each request its own short-lived access token, and a
  // store kept from an earlier request (a warm function) fails with "Token expired".
  private get store() {
    return getStore({ name: "paper-bot", consistency: "strong" });
  }

  async getJSON<T>(key: string): Promise<T | null> {
    const v = (await this.store.get(key, { type: "json" })) as T | null;
    return v ?? null;
  }

  async setJSON(key: string, value: unknown): Promise<void> {
    await this.store.setJSON(key, value);
  }

  async createJSON(key: string, value: unknown): Promise<boolean> {
    const { modified } = await this.store.setJSON(key, value, { onlyIfNew: true });
    return modified;
  }

  async list(prefix: string): Promise<string[]> {
    const { blobs } = await this.store.list({ prefix });
    return blobs.map((b) => b.key).sort();
  }

  async delete(key: string): Promise<void> {
    await this.store.delete(key);
  }
}
