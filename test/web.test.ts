import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStorage } from "../src/storage.ts";
import { handle, type Backend } from "../src/web.ts";
import { loadState } from "../src/store.ts";
import { collectCharts, saveCharts } from "../src/charts.ts";
import type { StepContext } from "../src/strategies.ts";

function setup() {
  const storage = new FileStorage(mkdtempSync(join(tmpdir(), "pt-web-")));
  const backend: Backend = {
    host: "netlify", checkEveryMinutes: 15, storage, basePath: "/v-secret",
    getState: () => loadState(storage, Date.now()),
    withdraw: async () => ({ ok: true, message: "queued" }),
    requestJob: async () => ({ ok: true, message: "queued" }),
    runtime: () => ({ backtestRunning: false, learningRunning: false }),
  };
  const go = (p: string, init?: RequestInit, ip = "1.2.3.4") => handle(new Request("http://x" + p, init), ip, backend);
  return { go, storage };
}
const form = (b: Record<string, string>): RequestInit => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b).toString() });

test("everything outside the secret address is a 404", async () => {
  const { go } = setup();
  for (const p of ["/", "/dashboard", "/api/state", "/login", "/v-secretX/"]) assert.equal((await go(p)).status, 404, p);
});

test("dashboard needs the password; first visit sets it", async () => {
  const { go } = setup();
  assert.equal((await go("/v-secret/api/state")).status, 401);
  assert.equal((await go("/v-secret/login", form({ password: "short", confirm: "short" }))).headers.get("location"), "/v-secret/login?weak=1");
  const r = await go("/v-secret/login", form({ password: "correct horse battery", confirm: "correct horse battery" }));
  assert.equal(r.headers.get("location"), "/v-secret/");
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  assert.match(r.headers.get("set-cookie") ?? "", /HttpOnly/i);
  const s = await go("/v-secret/api/state", { headers: { cookie } });
  assert.equal(s.status, 200);
  const j = (await s.json()) as { simulated: boolean; accounts: unknown[] };
  assert.equal(j.simulated, true);
  assert.equal(j.accounts.length, 5);
  const page = await (await go("/v-secret/", { headers: { cookie } })).text();
  assert.ok(!page.includes("{{BASE}}"));
  assert.ok(page.includes('"/v-secret"'));
});

test("wrong passwords are throttled and a second setup can't replace the password", async () => {
  const { go } = setup();
  await go("/v-secret/login", form({ password: "correct horse battery", confirm: "correct horse battery" }));
  const again = await go("/v-secret/login", form({ password: "attacker password", confirm: "attacker password" }), "9.9.9.9");
  assert.notEqual(again.headers.get("location"), "/v-secret/");
  for (let i = 0; i < 7; i++) await go("/v-secret/login", form({ password: "guess guess " + i }), "5.5.5.5");
  const blocked = await go("/v-secret/login", form({ password: "correct horse battery" }), "5.5.5.5");
  assert.ok(!(blocked.headers.get("location") === "/v-secret/" && blocked.headers.get("set-cookie")), "locked out after too many tries");
});

test("state-changing calls need the dashboard header", async () => {
  const { go } = setup();
  const r = await go("/v-secret/login", form({ password: "correct horse battery", confirm: "correct horse battery" }));
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  assert.equal((await go("/v-secret/api/withdraw", { method: "POST", headers: { cookie }, body: "{}" })).status, 403);
});

test("account chart: saved bars behind the password, finest bars win", async () => {
  const { go, storage } = setup();
  const bars = (n: number, ms: number) => Array.from({ length: n }, (_, i) => ({ t: i * ms, o: 10 + i, h: 11 + i, l: 9 + i, c: 10.5 + i, v: 100 }));
  const ctx = (barMs: number, n: number) => ({ series: { "BTC-USD": { barMs, candles: bars(n, barMs), vwap: bars(n, barMs).map((b) => b.c) } } }) as unknown as StepContext;
  const charts = collectCharts([ctx(21_600_000, 50), ctx(300_000, 400)], 1234);
  assert.equal(charts["BTC-USD"]!.barMs, 300_000);
  assert.equal(charts["BTC-USD"]!.t.length, 300);
  await saveCharts(storage, charts);
  assert.equal((await go("/v-secret/api/chart?symbol=BTC-USD")).status, 401);
  const r = await go("/v-secret/login", form({ password: "correct horse battery", confirm: "correct horse battery" }));
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  const j = (await (await go("/v-secret/api/chart?symbol=BTC-USD", { headers: { cookie } })).json()) as { chart: { c: number[]; savedAt: number } };
  assert.equal(j.chart.c.at(-1), 409.5);
  assert.equal(j.chart.savedAt, 1234);
  assert.equal((await go("/v-secret/api/chart?symbol=" + encodeURIComponent("<x>"), { headers: { cookie } })).status, 400);
});
