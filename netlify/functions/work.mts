// The background worker: one bot check, then any daily job that is due. Runs up to 15 minutes.
// It is the only code that writes the ledger, so changes never collide; dashboard requests
// (withdrawals, re-runs) wait in a queue and are applied here.
import type { Config } from "@netlify/functions";
import { BlobStorage } from "../../src/blob-storage.ts";
import { workerKey, withLock } from "../../src/netlify-shared.ts";
import { loadState, saveState, dailyBackup } from "../../src/store.ts";
import { tick, dueJobs, runBacktest, runLearning, applyRequests, recordError, logRequest } from "../../src/core.ts";
import { runSweep, sweepDue } from "../../src/sweep.ts";
import { runRuleTest, ruleTestDue } from "../../src/ruletest.ts";
import { dayKey } from "../../src/time.ts";
import { snapshotPositions, syncAlpaca } from "../../src/alpaca.ts";
import { collectCharts, saveCharts } from "../../src/charts.ts";
import type { StepContext } from "../../src/strategies.ts";

export default async (req: Request) => {
  const storage = new BlobStorage();
  const key = await workerKey(storage);
  const got = req.headers.get("x-worker-key") ?? "";
  if (got.length !== key.length || got !== key) return;

  const slot = Math.floor(Date.now() / (14 * 60_000)); // at most one run per 14-minute window, even if a wake is retried
  if (!(await storage.createJSON(`runs/${slot}`, { at: Date.now() }))) return;

  await withLock(storage, 14 * 60_000, async () => {
    const now = Date.now();
    const state = await loadState(storage, now);
    const asked = await applyRequests(storage, state, now);
    const ctxs: StepContext[] = [];
    const before = snapshotPositions(state.live);
    await tick(state, now, (_cfg, ctx) => ctxs.push(ctx));
    // Copy this check's trades to the Alpaca practice (paper) account, if its keys are set. Paper money only.
    await syncAlpaca(state, before, Date.now()).catch((e) => recordError(state, "alpaca practice account", e));
    await saveState(storage, state);
    await saveCharts(storage, collectCharts(ctxs, now)).catch((e) => recordError(state, "charts", e));
    await dailyBackup(storage, state, dayKey(now)).catch((e) => recordError(state, "backup", e));

    // Self-improvement: every 6 hours, test looser and tighter crypto rules and promote what wins on unseen weeks.
    // It gets its own run; the 30-day test then follows at the next check.
    let swept = false;
    if (sweepDue(state, now)) {
      swept = true;
      try {
        await runSweep(state, Date.now(), (id) => state.live[id]?.paramsVersion ?? 1);
      } catch (e) {
        recordError(state, "tuning sweep", e);
      }
      await saveState(storage, state);
    }
    // Entry/exit rule test: once a day (and right after a new rule list ships), in a run of its own.
    if (!swept && ruleTestDue(state, now)) {
      swept = true;
      try {
        await runRuleTest(state, Date.now(), (id) => state.live[id]?.paramsVersion ?? 1);
      } catch (e) {
        recordError(state, "entry/exit rule test", e);
      }
      await saveState(storage, state);
    }
    const due = dueJobs(state, now);
    if (!swept && (due.backtest || asked.backtest)) {
      try {
        await runBacktest(state, Date.now());
        if (asked.backtest) logRequest(state, "backtest", true, "Backtest re-run finished.");
      } catch (e) {
        recordError(state, "backtest", e);
      }
      await saveState(storage, state);
    }
    if (!swept && (due.learn || asked.learn)) {
      try {
        const log = await runLearning(state, Date.now());
        if (asked.learn) logRequest(state, "learn", true, log.join(" ").slice(0, 400));
      } catch (e) {
        recordError(state, "learning", e);
      }
      await saveState(storage, state);
    }
  });

  // Keep only the last day of run markers.
  const runs = await storage.list("runs/");
  for (const k of runs.slice(0, Math.max(0, runs.length - 110))) await storage.delete(k);
};

export const config: Config = {
  background: true,
  path: "/internal/work",
};
