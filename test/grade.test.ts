import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS } from "../src/config.ts";
import { newAccount } from "../src/engine.ts";
import { gradeAccount, letterFor, provenWinRate, breakEvenWinRate, rankGrades, READINESS } from "../src/grade.ts";
import { sinceStart } from "../src/recap.ts";
import type { AccountState, Trade } from "../src/types.ts";

const DAY = 86_400_000;

/** An account with `n` closed trades over `days`, winning `wins` of them by +win and losing the rest by -loss. */
function withTrades(n: number, wins: number, win: number, loss: number, days: number): AccountState {
  const a = newAccount(ACCOUNTS[0]!, "live", 0);
  let eq = a.startingBalance;
  a.equityCurve = [{ t: 0, equity: eq } as AccountState["equityCurve"][number]];
  for (let i = 0; i < n; i++) {
    const net = i < wins ? win : -loss;
    const t = Math.round(((i + 1) / n) * days * DAY);
    a.trades.push({ id: "t" + i, accountId: a.id, mode: "live", symbol: "BTC-USD", market: "crypto", side: "long", qty: 1, entryPrice: 1, exitPrice: 1, entryTime: t - 60_000, exitTime: t, holdMinutes: 1, grossPnl: net, fees: 0, borrowCost: 0, netPnl: net, returnPct: 0, rMultiple: 0, entryReason: "", exitReason: "", entryReadings: {}, exitReadings: {}, maxFavorablePct: 0, maxAdversePct: 0, paramsVersion: 1, carriesToRobinhood: true } as Trade);
    eq += net;
    a.equityCurve.push({ t, equity: eq } as AccountState["equityCurve"][number]);
  }
  a.cash = eq;
  return a;
}

test("grading scale and statistics", () => {
  assert.equal(letterFor(95).grade, "A+");
  assert.equal(letterFor(80).grade, "A");
  assert.equal(letterFor(69.9).grade, "C");
  assert.equal(letterFor(10).grade, "F");
  assert.equal(provenWinRate(0, 0), 0);
  // 60 of 100 wins: the record proves a little above 50%.
  const p = provenWinRate(60, 100);
  assert.ok(p > 50 && p < 60, String(p));
  // Same win rate on 10 trades proves much less.
  assert.ok(provenWinRate(6, 10) < 35);
  assert.equal(breakEvenWinRate(2, 1), 33.3);
  assert.equal(breakEvenWinRate(0, 1), 100);
});

test("an account is not graded until it has 10 trades", () => {
  const g = gradeAccount(withTrades(5, 4, 1, 1, 2), 3 * DAY);
  assert.equal(g.allTime.graded, false);
  assert.equal(g.allTime.grade, "—");
  assert.equal(g.readiness.meets, false);
});

test("a strong, long record gets a top grade and meets readiness only with a backtest that agrees", () => {
  const a = withTrades(80, 56, 1.2, 0.8, 20);
  const noBt = gradeAccount(a, 21 * DAY, null);
  assert.ok(noBt.allTime.graded);
  assert.ok(["A+", "A", "B"].includes(noBt.allTime.grade), noBt.allTime.grade);
  assert.equal(noBt.allTime.early, false);
  assert.equal(noBt.readiness.meets, false, "no 30-day test yet");
  assert.equal(noBt.readiness.checks.find((c) => c.key === "backtest")!.pass, false);
  const bt = withTrades(40, 26, 1, 0.8, 30);
  const noFresh = gradeAccount(a, 21 * DAY, bt);
  assert.equal(noFresh.readiness.meets, false, "fresh weeks and the market check are still missing");
  const fresh = withTrades(30, 18, 1, 0.8, 30);
  const beats = { symbol: "BTC-USD", name: "holding Bitcoin", accountPct: 37.6, marketPct: 5, beats: true, since: 0 };
  const g = gradeAccount(a, 21 * DAY, bt, { holdout: fresh, vs: beats });
  assert.equal(g.readiness.meets, true, g.readiness.summary);
  assert.equal(g.readiness.pct, 100);
  // Same record, but holding Bitcoin did better: not ready.
  const lags = gradeAccount(a, 21 * DAY, bt, { holdout: fresh, vs: { ...beats, marketPct: 50, beats: false } });
  assert.equal(lags.readiness.meets, false);
  assert.equal(lags.readiness.checks.find((c) => c.key === "beatsMarket")!.pass, false);
  // A lucky streak: great live record, but it loses on the fresh weeks.
  const unlucky = gradeAccount(a, 21 * DAY, bt, { holdout: withTrades(30, 8, 1, 0.8, 30), vs: beats });
  assert.equal(unlucky.readiness.checks.find((c) => c.key === "freshWeeks")!.pass, false);
  assert.equal(unlucky.readiness.meets, false);
});

test("a losing record grades low and is not ready; ranking puts the better account first", () => {
  const bad = withTrades(60, 20, 0.5, 0.6, 20);
  const g = gradeAccount(bad, 21 * DAY, null);
  assert.equal(g.allTime.grade, "F");
  assert.equal(g.readiness.meets, false);
  assert.ok(g.readiness.pct < 70);
  const good = { id: "good", grade: gradeAccount(withTrades(60, 42, 1, 0.8, 20), 21 * DAY) };
  const worse = { id: "bad", grade: g };
  const none = { id: "new", grade: gradeAccount(withTrades(2, 1, 1, 1, 1), 21 * DAY) };
  rankGrades([none, worse, good]);
  assert.deepEqual([good.grade.rank, worse.grade.rank, none.grade.rank], [1, 2, 3]);
  assert.equal(good.grade.rankOf, 3);
});

test("readiness needs enough trades and days", () => {
  const short = gradeAccount(withTrades(READINESS.trades, 40, 1, 0.8, 3), 4 * DAY, withTrades(40, 30, 1, 0.8, 30));
  assert.equal(short.readiness.checks.find((c) => c.key === "days")!.pass, false);
  assert.equal(short.readiness.meets, false);
  assert.match(short.readiness.summary, /more days/);
});

test("since-start recap lists every account with its grade", () => {
  const accounts: Record<string, AccountState> = {};
  for (const c of ACCOUNTS) accounts[c.id] = newAccount(c, "live", 0);
  const r = sinceStart(accounts, null, DAY);
  assert.equal(r.accounts.length, ACCOUNTS.length);
  assert.ok(r.accounts.every((x) => x.grade.rank! >= 1 && typeof x.summary === "string"));
  assert.deepEqual(r.readyAccounts, []);
});
