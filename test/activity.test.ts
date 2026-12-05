import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS } from "../src/config.ts";
import { emptyState, normalize } from "../src/store.ts";
import { logCheck, snapshotBefore, MAX_ACTIVITY } from "../src/activity.ts";
import type { Position, Trade } from "../src/types.ts";

const NOW = Date.parse("2026-12-05T20:00:00Z");

function pos(id: string): Position {
  return { id, symbol: "PEPE-USD", market: "crypto", side: "long", qty: 1000, entryPrice: 1, entryTime: NOW - 300000, stop: 0.98, target: 1.04, initialRisk: 0.02, entryReason: "Bounce off VWAP", entryReadings: { "agent: risk": "OK, 1% risk" }, feesPaid: 0, borrowPaid: 0, lastBorrowAccrual: NOW, breakevenArmed: false, bestPrice: 1, worstPrice: 1 };
}

test("the feed records a new trade with its agent verdicts, a close with its P&L, and a check summary", () => {
  const s = normalize(emptyState(NOW - 86400000), NOW - 86400000);
  const id = Object.keys(s.live)[0]!;
  const before = snapshotBefore(s);
  const a = s.live[id]!;
  a.positions.push(pos("p1"));
  a.trades.push({ ...pos("p0"), id: "t0", accountId: id, mode: "live", exitPrice: 1.04, exitTime: NOW - 60000, holdMinutes: 30, grossPnl: 40, fees: 1, borrowCost: 0, netPnl: 39, returnPct: 3.9, rMultiple: 2, exitReason: "Target hit", exitReadings: {}, maxFavorablePct: 4, maxAdversePct: 0.5 } as unknown as Trade);
  a.lastCheck = { at: NOW, mode: "normal", pricesOk: 10, pricesOf: 10, bars: 10, setups: 2, oneAway: 1, opened: 1, blocks: {}, note: "" } as never;
  logCheck(s, before, ACCOUNTS, NOW);
  const kinds = (s.activity ?? []).map((e) => e.kind);
  assert.deepEqual(kinds.slice(0, 2).sort(), ["close", "open"]);
  assert.equal(kinds[kinds.length - 1], "check");
  const open = s.activity!.find((e) => e.kind === "open")!;
  assert.equal(open.agents?.risk, "OK, 1% risk");
  assert.equal(s.activity!.find((e) => e.kind === "close")!.pnl, 39);
  // A second check with nothing new adds only its own summary line.
  const n = s.activity!.length;
  logCheck(s, snapshotBefore(s), ACCOUNTS, NOW);
  assert.equal(s.activity!.length, n + 1);
});

test("the feed keeps only the newest events", () => {
  const s = normalize(emptyState(NOW), NOW);
  const id = Object.keys(s.live)[0]!;
  for (let k = 0; k < MAX_ACTIVITY + 20; k++) {
    const before = snapshotBefore(s);
    s.live[id]!.positions.push(pos("p" + k));
    logCheck(s, before, ACCOUNTS, NOW + k);
  }
  assert.equal(s.activity!.length, MAX_ACTIVITY);
  assert.ok(s.activity![0]!.id > 1);
});
