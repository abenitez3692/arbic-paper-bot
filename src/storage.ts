// Where the paper ledger lives. Two interchangeable backends:
//   - FileStorage: JSON files on the machine's own disk (own-computer mode)
//   - BlobStorage (src/blob-storage.ts): Netlify Blobs (Netlify mode)
// Keys look like "state", "secrets", "requests/withdraw-...".
import { mkdir, readFile, rename, writeFile, readdir, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Storage {
  getJSON<T>(key: string): Promise<T | null>;
  setJSON(key: string, value: unknown): Promise<void>;
  /** Writes only if the key does not exist yet. Returns false if it already existed. */
  createJSON(key: string, value: unknown): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

const safe = (key: string): string => {
  if (!/^[a-z0-9][a-z0-9/_.-]*$/i.test(key) || key.includes("..")) throw new Error(`bad storage key ${key}`);
  return key;
};

export class FileStorage implements Storage {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  private path(key: string): string {
    return join(this.dir, `${safe(key)}.json`);
  }

  async getJSON<T>(key: string): Promise<T | null> {
    const p = this.path(key);
    if (!existsSync(p)) return null;
    return JSON.parse(await readFile(p, "utf8")) as T;
  }

  async setJSON(key: string, value: unknown): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    await writeFile(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, p);
  }

  async createJSON(key: string, value: unknown): Promise<boolean> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    try {
      await writeFile(p, JSON.stringify(value), { encoding: "utf8", mode: 0o600, flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const dir = join(this.dir, dirname(`${safe(prefix)}x`));
    if (!existsSync(dir)) return [];
    const base = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/") + 1) : "";
    const names = await readdir(dir);
    return names
      .filter((n) => n.endsWith(".json"))
      .map((n) => base + n.slice(0, -5))
      .filter((k) => k.startsWith(prefix))
      .sort();
  }

  async delete(key: string): Promise<void> {
    const p = this.path(key);
    if (existsSync(p)) await unlink(p);
  }
}
