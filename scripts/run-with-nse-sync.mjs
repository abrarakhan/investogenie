import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMarketOpenNow, isTradingDay, latestExpectedSessionDate, marketHolidayDates, refreshMarketHolidays } from "../lib/market-calendar.mjs";
import { planIndiaPostCloseStage } from "../lib/postCloseQuoteWindow.mjs";
import { createTradeRecoveryRunner } from "../lib/tradeRecoveryRunner.mjs";
import { createWatchedChildRunner } from "../lib/watchedChildRunner.mjs";
import { planDailyJob } from "../lib/dailyJobWindow.mjs";
import { startEodScheduler } from "./eod-scheduler.mjs";
import { startMlSnapshotScheduler } from "./ml-snapshot-scheduler.mjs";
import { runForwardTestStage } from "./forward-test-scheduler.mjs";

const mode = process.argv[2];
if (mode !== "dev" && mode !== "start") {
  console.error("Usage: node scripts/run-with-nse-sync.mjs <dev|start> [next options]");
  process.exit(2);
}

const root = process.cwd();
const marketCalendarFile = process.env.MARKET_CALENDAR_FILE ?? resolve(root, ".runtime-india-market-holidays.json");
const envFile = resolve(root, ".env.local");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const nextCli = resolve(root, "node_modules/next/dist/bin/next");
const pipeline = resolve(root, "pipelines/nse_yfinance_sync.py");
const indiaQuotePipeline = resolve(root, "pipelines/india_quotes_sync.py");
const breezeHistoryPipeline = resolve(root, "pipelines/breeze_ohlcv_sync.py");
const breezeIntradayPipeline = resolve(root, "pipelines/breeze_intraday_sync.py");
const sessionVolumeCurvePipeline = resolve(root, "pipelines/session_volume_curve_sync.py");
const breezeMarketWorker = resolve(root, "workers/breeze_market_daemon.py");
const breezeAccountWorker = resolve(root, "workers/breeze_account_sync.py");
const breezeAutoBuyWorker = resolve(root, "workers/breeze_auto_buy.py");
const corporateResultsPipeline = resolve(root, "pipelines/corporate_results_sync.py");
const usPipeline = resolve(root, "pipelines/us_market_sync.py");
const usSecFundamentalsPipeline = resolve(root, "pipelines/sec_edgar_fundamentals.py");
const usHistoryPipeline = resolve(root, "pipelines/us_history_sync.py");
const macroPipeline = resolve(root, "pipelines/macro_sync.py");
const amfiSchemeMasterScript = resolve(root, "scripts/sync-amfi-scheme-master.mjs");
const mlSnapshotScript = resolve(root, "scripts/capture-ml-snapshots.mjs");
const strongSwingParityPipeline = resolve(root, "pipelines/strong_swing_parity.py");
const screenerFeaturePipeline = resolve(root, "pipelines/screener_technical_features.py");
const shareholdingPipeline = resolve(root, "pipelines/shareholding_sync.py");
const trendContinuationPipeline = resolve(root, "pipelines/trend_continuation.py");
const strategyRetrospectivePipeline = resolve(root, "pipelines/strategy_retrospective.py");
const screenerRefreshScript = resolve(root, "scripts/refresh-screener.mjs");
const eodFeaturesRefreshScript = resolve(root, "scripts/refresh-eod-features.mjs");
const pythonCandidates = [
  process.env.PYTHON_BIN,
  resolve(root, ".venv/bin/python"),
  resolve(root, ".venv/bin/python3"),
  "python3",
].filter(Boolean);
const python = pythonCandidates.find((candidate) =>
  candidate.includes("/") ? existsSync(candidate) : true,
);
if (python && !process.env.CAS_PDF_PYTHON) process.env.CAS_PDF_PYTHON = python;
if (python && !process.env.PYTHON_BIN) process.env.PYTHON_BIN = python;

const syncHour = Number(process.env.NSE_SYNC_HOUR_IST ?? 18);
const syncMinute = Number(process.env.NSE_SYNC_MINUTE_IST ?? 30);
const syncSleep = process.env.NSE_SYNC_SLEEP_SECONDS ?? "1.2";
const syncDisabled = process.env.NSE_SYNC_DISABLED === "1";
// Production restarts must become responsive before optional maintenance jobs
// begin. Timed schedules remain active when immediate startup runs are skipped.
const startupSyncDisabled = process.env.STARTUP_SYNC_DISABLED === "1";
let eodChild = null;
const nseSyncProvider = (process.env.NSE_SYNC_PROVIDER ?? "bhavcopy").toLowerCase();
const nseBhavcopyMaxSessions = process.env.NSE_BHAVCOPY_MAX_SESSIONS ?? "20";
const breezeHistoryLimit = process.env.BREEZE_HISTORY_LIMIT ?? "750";
const breezeHistoryDays = process.env.BREEZE_HISTORY_DAYS ?? "10";
const breezeHistorySleep = process.env.BREEZE_HISTORY_SLEEP_SECONDS ?? "0.2";
// The single scheduleDailySync() attempt at syncHour:syncMinute IST treats a
// 200-response "bhavcopy not available" as a normal, successful run (it's a
// legitimate outcome on a market holiday) and does not retry — the next
// attempt is a full 24h later. NSE/BSE bhavcopy publication time can drift by
// an hour or two on an ordinary trading day, so a single miss otherwise
// leaves the data a full day stale even though the file lands soon after.
// This watchdog is additive: it only fires more attempts on a day the file
// still hasn't shown up, bounded so it can't retry forever.
const nseCatchupDisabled = process.env.NSE_CATCHUP_DISABLED === "1";
const nseCatchupRetryMinutes = Number(process.env.NSE_CATCHUP_RETRY_MINUTES ?? 30);
const nseCatchupMaxAttempts = Number(process.env.NSE_CATCHUP_MAX_ATTEMPTS ?? 6);
const fundamentalsSleep = process.env.FUNDAMENTALS_SYNC_SLEEP_SECONDS ?? "1.5";
// Statement backfill is deliberately incremental. Without a default cap, the
// first run after adding a new statement type would attempt the full market.
const fundamentalsLimit = process.env.FUNDAMENTALS_SYNC_LIMIT ?? "250";
const fundamentalsDisabled = process.env.FUNDAMENTALS_SYNC_DISABLED === "1";
const usQuoteDisabled = process.env.US_QUOTE_SYNC_DISABLED === "1";
const forwardTestDisabled = process.env.FORWARD_TEST_DISABLED === "1";
const usQuoteLimit = process.env.US_QUOTE_LIMIT ?? "1500";
const usQuoteBatchSize = process.env.US_QUOTE_BATCH_SIZE ?? "100";
const usGoogleFallbackLimit = process.env.US_GOOGLE_FALLBACK_LIMIT ?? "100";
const marketRefreshIntervalMinutes = Number(process.env.MARKET_REFRESH_INTERVAL_MINUTES ?? 60);
const marketHoursQuoteRefreshIntervalMinutes = Number(
  process.env.MARKET_HOURS_QUOTE_REFRESH_INTERVAL_MINUTES
    ?? process.env.INDIA_MARKET_QUOTE_REFRESH_INTERVAL_MINUTES
    ?? 2,
);
const marketHoursQuoteRefreshDisabled =
  process.env.MARKET_HOURS_QUOTE_REFRESH_DISABLED === "1"
  || process.env.INDIA_MARKET_QUOTE_REFRESH_DISABLED === "1";
const indiaQuoteBatchSize = process.env.INDIA_LIVE_QUOTE_BATCH_SIZE ?? "100";
const indiaQuoteSleep = process.env.INDIA_LIVE_QUOTE_SLEEP_SECONDS ?? "0.2";
const newsRefreshIntervalMinutes = Number(process.env.NEWS_REFRESH_INTERVAL_MINUTES ?? 60);
const newsRefreshDisabled = process.env.NEWS_REFRESH_DISABLED === "1";
const mobileAlertIntervalMinutes = Number(process.env.MOBILE_ALERT_INTERVAL_MINUTES ?? 2);
const mobileAlertsDisabled = process.env.MOBILE_ALERTS_DISABLED === "1";
const trendContinuationIntervalMinutes = Number(process.env.TREND_CONTINUATION_INTERVAL_MINUTES ?? 2);
const trendContinuationTimeoutMs = Number(process.env.TREND_CONTINUATION_TIMEOUT_MS ?? 110_000);
const trendContinuationDisabled = process.env.TREND_CONTINUATION_DISABLED === "1";
const sectorThrustIntervalMinutes = Number(process.env.SECTOR_THRUST_INTERVAL_MINUTES ?? 5);
const sectorThrustTimeoutMs = Number(process.env.SECTOR_THRUST_TIMEOUT_MS ?? 90_000);
const sectorThrustDisabled = process.env.SECTOR_THRUST_DISABLED === "1";
const sectorThrustPipeline = resolve(root, "pipelines/sector_thrust_scan.py");
const tradeRecoveryPipeline = resolve(root, "pipelines/trade_recovery_monitor.py");
const sectorThrustChildren = new Map();
const trendContinuationChildren = new Map();
let sectorThrustTimer = null;
let tradeRecoveryTimer = null;
const tradeRecoveryChildren = new Map();
const breezeAccountSyncIntervalMinutes = Number(process.env.BREEZE_ACCOUNT_SYNC_INTERVAL_MINUTES ?? 5);
const breezeAccountSyncDisabled = process.env.BREEZE_ACCOUNT_SYNC_DISABLED === "1";
const gmailDisclosureSyncIntervalHours = Number(process.env.GMAIL_DISCLOSURE_SYNC_INTERVAL_HOURS ?? 24);
const gmailDisclosureSyncDisabled = process.env.GMAIL_DISCLOSURE_SYNC_DISABLED === "1";
const usSyncSleep = process.env.US_SYNC_SLEEP_SECONDS ?? "0.4";
const usFundamentalsLimit = process.env.US_FUNDAMENTALS_LIMIT ?? "250";
const usFundamentalsStaleDays = process.env.US_FUNDAMENTALS_STALE_DAYS ?? "7";
const usFundamentalsDisabled = process.env.US_FUNDAMENTALS_SYNC_DISABLED === "1";
const usSecFundamentalsDisabled = process.env.US_SEC_FUNDAMENTALS_SYNC_DISABLED === "1";
const usSecFundamentalsLimit = process.env.US_SEC_FUNDAMENTALS_LIMIT ?? "1000";
const usSecFundamentalsStaleDays = process.env.US_SEC_FUNDAMENTALS_STALE_DAYS ?? "7";
const usSecFundamentalsSleep = process.env.US_SEC_FUNDAMENTALS_SLEEP_SECONDS ?? "0.12";
const usHistoryDisabled = process.env.US_HISTORY_SYNC_DISABLED === "1";
// pipelines/us_history_sync.py pulls from free/unofficial Yahoo Finance (yfinance),
// NOT the paid Tiingo API — Tiingo's key/module (lib/ingest/usHistory.ts) is unused
// by this recurring job. Yahoo has no published rate tier; 150/hour is a
// conservative empirical ceiling (well under the ~28/min sustained rate the same
// script ran at during the 2026-07-24 backfill) chosen to keep the full ~8,500
// US-symbol universe cycling roughly every ~2.4 days, comfortably inside the
// 3-day staleness threshold Data Health checks against. The previous default of
// 50/hour meant a ~7-day cycle, which could never catch up.
const usHistoryLimit = process.env.US_HISTORY_LIMIT ?? "150";
const usHistoryMinBars = process.env.US_HISTORY_MIN_BARS ?? "260";
const usHistorySleep = process.env.US_HISTORY_SLEEP_SECONDS ?? "0.25";
const macroSyncDisabled = process.env.MACRO_SYNC_DISABLED === "1";
const macroSyncYears = process.env.MACRO_SYNC_YEARS ?? "5";
const amfiSyncDisabled = process.env.AMFI_SCHEME_SYNC_DISABLED === "1";
const amfiSyncHour = Number(process.env.AMFI_SCHEME_SYNC_HOUR_IST ?? 6);
const amfiSyncMinute = Number(process.env.AMFI_SCHEME_SYNC_MINUTE_IST ?? 30);
const backfillDisabled =
  process.env.BACKFILL_CRON_ENABLED === "0" ||
  process.env.BACKFILL_CRON_DISABLED === "1";
const backfillIndiaHour = Number(process.env.BACKFILL_INDIA_HOUR_IST ?? 17);
const backfillUsHour = Number(process.env.BACKFILL_US_HOUR_IST ?? 22);
const emailDigestDisabled = process.env.EMAIL_DIGEST_CRON_DISABLED === "1";
const emailDigestHour = Number(process.env.EMAIL_DIGEST_HOUR_IST ?? 7);
const emailDigestMinute = Number(process.env.EMAIL_DIGEST_MINUTE_IST ?? 0);
// A transient failure at send time (laptop waking, DNS/Wi-Fi not up yet) must not
// burn the whole day, so retry a bounded number of times before giving up.
const emailDigestMaxAttempts = Number(process.env.EMAIL_DIGEST_MAX_ATTEMPTS ?? 5);
const emailDigestRetryMs = Number(process.env.EMAIL_DIGEST_RETRY_MINUTES ?? 5) * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

let syncChild = null;
let syncPromise = null;
let fundamentalsChild = null;
let usFundamentalsChild = null;
let usSecFundamentalsChild = null;
let usHistoryChild = null;
let macroChild = null;
let amfiChild = null;
let amfiPromise = null;
let amfiDailyTimer = null;
let marketRefreshChild = null;
let marketRefreshPromise = null;
let marketRefreshTimer = null;
let marketHoursQuoteRefreshTimer = null;
let marketHoursQuoteRefreshPromise = null;
let indiaLiveQuoteChild = null;
let usLiveQuoteChild = null;
let breezeChild = null;
let breezeRestartTimer = null;
let breezeIntradayChild = null;
let breezeAccountChild = null;
let breezeAccountTimer = null;
let breezeAutoBuyChild = null;
let mlSnapshotChild = null;
let newsRefreshTimer = null;
let newsRefreshPromise = null;
let mobileAlertTimer = null;
let mobileAlertPromise = null;
let trendContinuationTimer = null;
let gmailDisclosureTimer = null;
let gmailDisclosurePromise = null;
let backfillTimer = null;
let dailyTimer = null;
let nseCatchupTimer = null;
let nseCatchupAttemptDate = null; // IST date the current attempt budget belongs to
let nseCatchupAttempts = 0;
let backfillPromise = null;
let lastBackfillIndiaDate = null;
let lastBackfillUsDate = null;
let emailDigestTimer = null;
let emailDigestPromise = null;
let lastEmailDigestDate = null;   // IST date of the last SUCCESSFUL send
let emailDigestAttemptDate = null; // IST date the current attempt run belongs to
let emailDigestAttempts = 0;
let emailDigestNextRetryAt = 0;    // epoch ms; gate for the next retry
let shuttingDown = false;

function startEmbeddedBreezeWorker() {
  if (
    process.env.BREEZE_WORKER_DISABLED === "1"
    || process.env.BREEZE_WORKER_MANAGED_EXTERNALLY === "1"
  ) return;
  if (!python || !existsSync(breezeMarketWorker) || breezeChild || shuttingDown) return;
  console.log("[breeze-market] embedded worker enabled; waiting for Settings credentials when absent");
  breezeChild = spawn(python, [breezeMarketWorker], {
    cwd: root,
    env: process.env,
    stdio: "inherit",
  });
  breezeChild.once("error", (error) => {
    console.error(`[breeze-market] local worker failed to start: ${error.message}`);
  });
  breezeChild.once("close", (code, signal) => {
    breezeChild = null;
    if (shuttingDown) return;
    console.warn(`[breeze-market] embedded worker exited (${signal ?? code}); retrying in 20 seconds`);
    breezeRestartTimer = setTimeout(startEmbeddedBreezeWorker, 20_000);
  });
}

function runBreezeAccountSync(trigger) {
  if (breezeAccountSyncDisabled || !python || !existsSync(breezeAccountWorker)) return;
  if (!isIndiaMarketOpen() && trigger !== "startup") return;
  if (breezeAccountChild) {
    console.log(`[breeze-account] skipping ${trigger}; prior reconciliation still running`);
    return;
  }
  console.log(`[breeze-account] starting ${trigger} read-only reconciliation`);
  breezeAccountChild = spawn(python, [breezeAccountWorker], {
    cwd: root,
    env: process.env,
    stdio: "inherit",
  });
  breezeAccountChild.once("error", (error) => {
    console.error(`[breeze-account] failed to start: ${error.message}`);
  });
  breezeAccountChild.once("close", (code, signal) => {
    breezeAccountChild = null;
    if (code !== 0 || signal) console.error(`[breeze-account] failed (${signal ?? `exit ${code}`})`);
  });
}

function scheduleBreezeAccountSync() {
  if (breezeAccountSyncDisabled || !Number.isFinite(breezeAccountSyncIntervalMinutes) || breezeAccountSyncIntervalMinutes <= 0) {
    console.log("[breeze-account] recurring reconciliation disabled");
    return;
  }
  console.log(`[breeze-account] read-only reconciliation every ${breezeAccountSyncIntervalMinutes} minutes during India market hours`);
  breezeAccountTimer = setInterval(
    () => runBreezeAccountSync("market-hours"),
    breezeAccountSyncIntervalMinutes * 60 * 1000,
  );
  setTimeout(() => runBreezeAccountSync("startup"), 10_000);
}

async function runBreezeAutoBuy() {
  if (!python || !existsSync(breezeAutoBuyWorker) || breezeAutoBuyChild || !isIndiaMarketOpen()) return;
  if (!process.env.CRON_SECRET) {
    console.error("[breeze-auto-buy] CRON_SECRET is not configured");
    return;
  }
  try {
    const response = await fetch("http://127.0.0.1:3000/api/cron/breeze-auto-buy", {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    if (!response.ok) throw new Error(`candidate refresh failed (${response.status})`);
  } catch (error) {
    console.error(`[breeze-auto-buy] ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  breezeAutoBuyChild = spawn(python, [breezeAutoBuyWorker], { cwd: root, env: process.env, stdio: "inherit" });
  breezeAutoBuyChild.once("close", (code, signal) => {
    breezeAutoBuyChild = null;
    if (code !== 0 || signal) console.error(`[breeze-auto-buy] failed (${signal ?? `exit ${code}`})`);
  });
}

function scheduleBreezeAutoBuy() {
  console.log("[breeze-auto-buy] fail-closed evaluator every 5 minutes during India market hours");
  setInterval(runBreezeAutoBuy, 5 * 60 * 1000);
  setTimeout(runBreezeAutoBuy, 20_000);
}

import { Client } from "pg";

const sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));

/**
 * Query cron_logs to check if a upstream sync is healthy.
 * Returns true if the sync succeeded in the last run.
 */
async function isUpstreamSyncHealthy(jobName, timeWindowHours = 24) {
  try {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) return true; // Assume healthy if DB not configured

    const client = new Client({ connectionString: databaseUrl });
    await client.connect();

    try {
      const result = await client.query(
        `SELECT status FROM public.cron_logs
         WHERE job = $1 AND created_at > NOW() - INTERVAL '${timeWindowHours} hours'
         ORDER BY created_at DESC LIMIT 1`,
        [jobName]
      );

      if (result.rows.length === 0) return true; // No history = assume healthy
      return result.rows[0].status === "ok";
    } finally {
      await client.end();
    }
  } catch (error) {
    // If we can't check, assume healthy (don't block startup)
    console.debug(`[health-check] Unable to check upstream ${jobName}: ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
}

// Sync job tracking for startup summary
const syncStats = {
  attempted: 0,
  succeeded: 0,
  failed: 0,
  skipped: 0,
  jobs: [],
};

function recordSyncJob(name, status, error = null, attempts = 1, durationMs = 0) {
  syncStats.jobs.push({ name, status, error, attempts, durationMs });
  if (status === "ok") syncStats.succeeded++;
  else if (status === "error") syncStats.failed++;
  else if (status === "skipped") syncStats.skipped++;
  syncStats.attempted++;
}

function printSyncSummary() {
  console.log("\n=== Startup Sync Summary ===");
  for (const job of syncStats.jobs) {
    const emoji = job.status === "ok" ? "✓" : job.status === "error" ? "✗" : "⊘";
    const duration = job.durationMs > 0 ? ` (${Math.round(job.durationMs / 1000)}s)` : "";
    const error = job.error ? ` — ${job.error}` : "";
    console.log(`${emoji} ${job.name}${duration}${error}`);
  }
  console.log(
    `\nTotal: ${syncStats.succeeded}✓ ${syncStats.failed}✗ ${syncStats.skipped}⊘ (${syncStats.attempted} attempted)`
  );
  if (syncStats.failed > 0) {
    console.warn("\n⚠️  Some syncs failed. App is running but data may be stale.");
  }
  console.log("============================\n");
}

function runNodeScript(label, script, nodeArgs = []) {
  return new Promise((resolveRun, rejectRun) => {
    console.log(`[market-refresh] ${label}`);
    marketRefreshChild = spawn(
      process.execPath,
      [...nodeArgs, resolve(root, script)],
      { cwd: root, env: process.env, stdio: "inherit" },
    );
    marketRefreshChild.once("error", rejectRun);
    marketRefreshChild.once("close", (code, signal) => {
      marketRefreshChild = null;
      if (signal) rejectRun(new Error(`${label} stopped by ${signal}`));
      else if (code !== 0) rejectRun(new Error(`${label} failed with exit code ${code}`));
      else resolveRun();
    });
  });
}

function runMarketPython(label, args) {
  return new Promise((resolveRun, rejectRun) => {
    if (!python) {
      rejectRun(new Error("no Python executable found"));
      return;
    }
    console.log(`[market-refresh] ${label}`);
    marketRefreshChild = spawn(
      python,
      args,
      { cwd: root, env: process.env, stdio: "inherit" },
    );
    marketRefreshChild.once("error", rejectRun);
    marketRefreshChild.once("close", (code, signal) => {
      marketRefreshChild = null;
      if (signal) rejectRun(new Error(`${label} stopped by ${signal}`));
      else if (code !== 0) rejectRun(new Error(`${label} failed with exit code ${code}`));
      else resolveRun();
    });
  });
}

async function waitForApp() {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch("http://127.0.0.1:3000/login");
      if (response.ok) return;
    } catch {
      // Next may still be compiling during startup.
    }
    await sleep(500);
  }
  throw new Error("Next.js did not become ready for the signal scan");
}

async function runMacroSync(trigger) {
  if (macroSyncDisabled) {
    console.log(`[macro-sync] ${trigger} sync disabled by MACRO_SYNC_DISABLED=1`);
    return;
  }
  if (!python) {
    console.error("[macro-sync] no Python executable found");
    return;
  }
  if (macroChild) {
    console.log(`[macro-sync] skipping ${trigger}; sync still running`);
    return;
  }

  const args = [macroPipeline, "--years", macroSyncYears];
  if (process.env.MACRO_SYNC_SERIES) args.push("--series", process.env.MACRO_SYNC_SERIES);
  if (process.env.MACRO_SYNC_DRY_RUN === "1") args.push("--dry-run");

  await new Promise((resolveRun) => {
    console.log(`[macro-sync] starting ${trigger} macro history update`);
    macroChild = spawn(python, args, { cwd: root, env: process.env, stdio: "inherit" });
    macroChild.on("error", (error) => {
      console.error(`[macro-sync] unable to start: ${error.message}`);
      macroChild = null;
      resolveRun();
    });
    macroChild.on("close", (code, signal) => {
      macroChild = null;
      if (signal) console.log(`[macro-sync] stopped by ${signal}`);
      else if (code === 0) console.log(`[macro-sync] ${trigger} update completed`);
      else console.error(`[macro-sync] ${trigger} update failed with exit code ${code}`);
      resolveRun();
    });
  });
}

function runAmfiSchemeMasterSync(trigger) {
  if (amfiSyncDisabled) {
    console.log(`[amfi-master] ${trigger} sync disabled by AMFI_SCHEME_SYNC_DISABLED=1`);
    return Promise.resolve();
  }
  if (amfiPromise) {
    console.log(`[amfi-master] skipping ${trigger}; sync still running`);
    return amfiPromise;
  }

  const startedAt = Date.now();
  amfiPromise = new Promise((resolveRun) => {
    console.log(`[amfi-master] starting ${trigger} scheme-master update`);
    amfiChild = spawn(
      process.execPath,
      [amfiSchemeMasterScript],
      { cwd: root, env: process.env, stdio: "inherit" },
    );
    amfiChild.once("error", (error) => {
      amfiChild = null;
      recordSyncJob(`amfi-master/${trigger}`, "error", error.message, 1, Date.now() - startedAt);
      console.error(`[amfi-master] unable to start: ${error.message}`);
      resolveRun();
    });
    amfiChild.once("close", (code, signal) => {
      amfiChild = null;
      const durationMs = Date.now() - startedAt;
      if (signal) {
        recordSyncJob(`amfi-master/${trigger}`, "error", `stopped by ${signal}`, 1, durationMs);
        console.log(`[amfi-master] stopped by ${signal}`);
      } else if (code === 0) {
        recordSyncJob(`amfi-master/${trigger}`, "ok", null, 1, durationMs);
        console.log(`[amfi-master] ${trigger} update completed`);
      } else {
        recordSyncJob(`amfi-master/${trigger}`, "error", `exit code ${code}`, 1, durationMs);
        console.error(`[amfi-master] ${trigger} update failed with exit code ${code}`);
      }
      resolveRun();
    });
  }).finally(() => {
    amfiPromise = null;
  });
  return amfiPromise;
}

function runMarketRefresh(trigger) {
  if (shuttingDown) return Promise.resolve();
  if (marketRefreshPromise) {
    console.log(`[market-refresh] skipping ${trigger}; refresh still running`);
    return marketRefreshPromise;
  }

  const t0 = Date.now();
  marketRefreshPromise = (async () => {
    try {
      console.log(`[market-refresh] starting ${trigger}`);
      // Listings only add or rename securities; existing assets keep their bars and
      // signals. An exchange refusing the download (BSE has returned 403) must not
      // block quotes, history and the signal scan for the whole refresh.
      await runNodeScript("refreshing security listings", "scripts/ingest-listings.mjs")
        .catch((error) => console.error(`[market-refresh] listings refresh failed; continuing: ${error.message ?? error}`));
      if (marketHoursQuoteRefreshPromise) {
        console.log("[market-refresh] waiting for the market-hours quote refresh to finish");
        await marketHoursQuoteRefreshPromise;
      }
      await runQuoteRefreshRequest("market-refresh");
      if (!usQuoteDisabled) {
        await runMarketPython("refreshing Yahoo/Google US quotes", [
          usPipeline,
          "--quotes-only",
          "--quote-batch-size",
          usQuoteBatchSize,
          "--quote-limit",
          usQuoteLimit,
          "--google-fallback-limit",
          usGoogleFallbackLimit,
          "--sleep",
          usSyncSleep,
        ]);
      }
      await runUSHistory(trigger);
      await runMacroSync(trigger);
      // The scan runs as its own process rather than through /api/cron/scan. Measured against
      // the same database and the same background sync load, the identical function takes ~17s
      // standalone and 90-112s inside the Next.js server — a penalty that repeatedly pushed it
      // past its timeout and left swing_signals stale. This also drops the dependency on the
      // app being up and on CRON_SECRET; the route stays available for manual triggers.
      await runSignalScan();
      console.log(`[market-refresh] ${trigger} completed`);

      const durationMs = Date.now() - t0;
      recordSyncJob(`market-refresh/${trigger}`, "ok", null, 1, durationMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const durationMs = Date.now() - t0;
      recordSyncJob(`market-refresh/${trigger}`, "error", message, 1, durationMs);
      console.error(`[market-refresh] ${trigger} failed: ${message}`);
    }
  })()
    .finally(() => {
      marketRefreshPromise = null;
    });
  return marketRefreshPromise;
}

function runSignalScan() {
  return runNodeScript("swing signal scan", "scripts/run-scan.mjs", [
    "--import", resolve(root, "scripts/ts-alias-hook.mjs"),
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
  ]);
}

function scheduleRecurringMarketRefresh() {
  if (!Number.isFinite(marketRefreshIntervalMinutes) || marketRefreshIntervalMinutes <= 0) {
    console.log("[market-refresh] recurring refresh disabled");
    return;
  }
  console.log(`[market-refresh] recurring refresh every ${marketRefreshIntervalMinutes} minutes`);
  marketRefreshTimer = setInterval(
    () => runMarketRefresh("recurring"),
    marketRefreshIntervalMinutes * 60 * 1000,
  );
  // Each restart (every deploy) restarts this interval, so several deploys in an evening
  // can postpone the scan indefinitely. Catch up once if the last good scan is overdue.
  setTimeout(() => catchUpMarketRefresh().catch((error) =>
    console.error(`[market-refresh] catch-up check failed: ${error.message ?? error}`)), 2 * 60 * 1000);
}

async function catchUpMarketRefresh() {
  if (shuttingDown || marketRefreshPromise || !process.env.DATABASE_URL) return;
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const { rows: [row] } = await client.query(
      `select extract(epoch from now() - max(created_at)) / 60 minutes_since
         from public.cron_logs where job='scan' and status='ok'`,
    );
    const minutesSince = row?.minutes_since === null || row?.minutes_since === undefined ? null : Number(row.minutes_since);
    if (minutesSince !== null && minutesSince < marketRefreshIntervalMinutes) {
      console.log(`[market-refresh] last scan ${minutesSince.toFixed(0)} min ago; no catch-up needed`);
      return;
    }
  } finally {
    await client.end().catch(() => {});
  }
  console.log("[market-refresh] last good scan is overdue after restart; running catch-up refresh");
  await runMarketRefresh("catch-up");
}

function istClock() {
  const now = new Date();
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return {
    date: ist.toISOString().slice(0, 10),
    day: ist.getUTCDay(),
    hour: ist.getUTCHours(),
    minute: ist.getUTCMinutes(),
  };
}

function isIndiaMarketOpen() {
  return isMarketOpenNow("IN");
}

function isUsMarketOpen() {
  return isMarketOpenNow("US");
}

async function runQuoteRefreshRequest(trigger) {
  await waitForApp();
  if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
  const response = await fetch("http://127.0.0.1:3000/api/cron/refresh-quotes", {
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`quote refresh failed (${response.status}): ${body}`);
  console.log(`[market-hours-quotes] ${trigger} completed: ${body}`);
  return body;
}

let lastIndiaPostCloseQuoteSyncDate = null;
let lastIndiaPostCloseRecoveryDate = null;
let indiaPostCloseRecoveryAttemptsDate = null;
let indiaPostCloseRecoveryAttempts = 0;
let indiaPostCloseQuoteSyncAttemptsDate = null;
let indiaPostCloseQuoteSyncAttempts = 0;
// Split/bonus events for the priority stocks, from Yahoo, once per IST night (market closed, after bhavcopy).
const corporateActionsDisabled = process.env.CORPORATE_ACTIONS_SYNC_DISABLED === "1";
const corporateActionsPipeline = resolve(root, "pipelines/corporate_actions_sync.py");
const corporateActionsTimeoutMs = Number(process.env.CORPORATE_ACTIONS_SYNC_TIMEOUT_MS ?? 600_000);
let corporateActionsTimer = null;
let corporateActionsChild = null;
let lastCorporateActionsDate = null;
let corporateActionsAttemptsDate = null;
let corporateActionsAttempts = 0;
const runTradeRecovery = createTradeRecoveryRunner({
  spawnFn: spawn,
  python,
  scriptPath: tradeRecoveryPipeline,
  scriptExists: () => existsSync(tradeRecoveryPipeline),
  cwd: root,
  env: process.env,
  activeChildren: tradeRecoveryChildren,
  isShuttingDown: () => shuttingDown,
  timeoutMs: 180_000,
  // EOD re-scores every open trade once after close; give it more room than the 5-minute LIVE pass.
  modeTimeoutMs: { EOD: Number(process.env.TRADE_RECOVERY_EOD_TIMEOUT_MS ?? 300_000) },
  sigkillGraceMs: 5_000,
});

function runIndiaLiveQuoteSync(trigger, { postClose = false } = {}) {
  if (!python) return Promise.reject(new Error("no Python executable found"));
  if (indiaLiveQuoteChild) {
    console.log(`[india-live-quotes] skipping ${trigger}; prior NSE/BSE sync still running`);
    return Promise.resolve({ ran: false });
  }

  const args = [
    indiaQuotePipeline,
    "--exchange", "ALL",
    "--batch-size", indiaQuoteBatchSize,
    "--sleep", indiaQuoteSleep,
    // Priority set only (open trades, signals, live targets): that is what the app acts on; the rest of the
    // universe gets its finalized close from the nightly NSE/BSE bhavcopy, which replaces any provisional quote.
    "--priority-only",
  ];
  if (postClose) args.push("--post-close");
  if (process.env.INDIA_LIVE_QUOTE_LIMIT) {
    args.push("--limit", process.env.INDIA_LIVE_QUOTE_LIMIT);
  }

  return new Promise((resolveRun, rejectRun) => {
    console.log(`[india-live-quotes] starting ${trigger} batched NSE/BSE Yahoo refresh`);
    indiaLiveQuoteChild = spawn(python, args, {
      cwd: root,
      env: process.env,
      stdio: "inherit",
    });
    indiaLiveQuoteChild.once("error", rejectRun);
    indiaLiveQuoteChild.once("close", (code, signal) => {
      indiaLiveQuoteChild = null;
      if (signal) rejectRun(new Error(`India live quote refresh stopped by ${signal}`));
      else if (code !== 0) rejectRun(new Error(`India live quote refresh failed with exit code ${code}`));
      else resolveRun({ ran: true });
    });
  });
}

function runUSLiveQuoteSync(trigger) {
  if (!python) return Promise.reject(new Error("no Python executable found"));
  if (usLiveQuoteChild) {
    console.log(`[us-live-quotes] skipping ${trigger}; prior US sync still running`);
    return Promise.resolve();
  }

  const args = [
    usPipeline,
    "--quotes-only",
    "--priority-only",
    "--intraday",
    "--quote-batch-size", usQuoteBatchSize,
    "--google-fallback-limit", usGoogleFallbackLimit,
    "--sleep", usSyncSleep,
  ];
  if (process.env.US_LIVE_QUOTE_LIMIT) args.push("--quote-limit", process.env.US_LIVE_QUOTE_LIMIT);

  return new Promise((resolveRun, rejectRun) => {
    console.log(`[us-live-quotes] starting ${trigger} priority Yahoo/Google quote and OHLCV refresh`);
    usLiveQuoteChild = spawn(python, args, { cwd: root, env: process.env, stdio: "inherit" });
    usLiveQuoteChild.once("error", rejectRun);
    usLiveQuoteChild.once("close", (code, signal) => {
      usLiveQuoteChild = null;
      if (signal) rejectRun(new Error(`US live quote refresh stopped by ${signal}`));
      else if (code !== 0) rejectRun(new Error(`US live quote refresh failed with exit code ${code}`));
      else resolveRun();
    });
  });
}

async function runMarketHoursQuoteRefresh(trigger) {
  if (marketHoursQuoteRefreshDisabled) {
    console.log(`[market-hours-quotes] ${trigger} refresh disabled`);
    return;
  }
  const indiaOpen = isIndiaMarketOpen();
  const indiaPostClose = !indiaOpen
    ? planIndiaPostCloseStage({
        now: new Date(),
        isTradingDayFn: isTradingDay,
        lastQuoteSyncDate: lastIndiaPostCloseQuoteSyncDate,
        lastRecoveryDate: lastIndiaPostCloseRecoveryDate,
        recoveryAttemptsDate: indiaPostCloseRecoveryAttemptsDate,
        recoveryAttempts: indiaPostCloseRecoveryAttempts,
        quoteSyncAttemptsDate: indiaPostCloseQuoteSyncAttemptsDate,
        quoteSyncAttempts: indiaPostCloseQuoteSyncAttempts,
      })
    : null;
  const usOpen = !usQuoteDisabled && isUsMarketOpen();
  if (!indiaOpen && !indiaPostClose && !usOpen) {
    console.log(`[market-hours-quotes] skipping ${trigger}; India and US markets are closed`);
    return;
  }
  if (marketHoursQuoteRefreshPromise) {
    console.log(`[market-hours-quotes] skipping ${trigger}; quote refresh still running`);
    return marketHoursQuoteRefreshPromise;
  }

  const openMarkets = [
    indiaOpen ? "NSE/BSE" : indiaPostClose ? "NSE/BSE post-close" : null,
    usOpen ? "US" : null,
  ].filter(Boolean).join(" + ");
  marketHoursQuoteRefreshPromise = (async () => {
    console.log(`[market-hours-quotes] starting ${trigger} ${openMarkets} quote refresh`);
    if (indiaOpen) {
      try {
        await runQuoteRefreshRequest(`${trigger}-priority`);
      } catch (error) {
        console.error(`[market-hours-quotes] ${trigger} priority fallback failed: ${error.message}`);
      }
      await runIndiaLiveQuoteSync(trigger);
    } else if (indiaPostClose) {
      if (indiaPostClose.runQuoteSync) {
        if (indiaPostCloseQuoteSyncAttemptsDate !== indiaPostClose.date) {
          indiaPostCloseQuoteSyncAttemptsDate = indiaPostClose.date;
          indiaPostCloseQuoteSyncAttempts = 0;
        }
        let syncResult;
        try {
          syncResult = await runIndiaLiveQuoteSync("post-close", { postClose: true });
        } catch (error) {
          // A failed attempt counts toward the daily cap so a persistently failing sync cannot loop until 16:10.
          indiaPostCloseQuoteSyncAttempts += 1;
          throw error;
        }
        if (syncResult?.ran) {
          indiaPostCloseQuoteSyncAttempts += 1;
          lastIndiaPostCloseQuoteSyncDate = indiaPostClose.date;
        }
      }
      if (indiaPostClose.runRecovery && lastIndiaPostCloseQuoteSyncDate === indiaPostClose.date) {
        if (indiaPostCloseRecoveryAttemptsDate !== indiaPostClose.date) {
          indiaPostCloseRecoveryAttemptsDate = indiaPostClose.date;
          indiaPostCloseRecoveryAttempts = 0;
        }
        indiaPostCloseRecoveryAttempts += 1;
        const recResult = await runTradeRecovery("IN", "EOD", "post-close");
        if (recResult?.ran) {
          lastIndiaPostCloseRecoveryDate = indiaPostClose.date;
        }
      }
    } else {
      await runQuoteRefreshRequest(trigger);
    }
    if (usOpen) await runUSLiveQuoteSync(trigger);
  })()
    .catch((error) => console.error(`[market-hours-quotes] ${trigger} failed: ${error.message}`))
    .finally(() => {
      marketHoursQuoteRefreshPromise = null;
    });
  return marketHoursQuoteRefreshPromise;
}

function scheduleMarketHoursQuoteRefresh() {
  if (marketHoursQuoteRefreshDisabled) {
    console.log("[market-hours-quotes] market-hours refresh disabled");
    return;
  }
  if (!Number.isFinite(marketHoursQuoteRefreshIntervalMinutes) || marketHoursQuoteRefreshIntervalMinutes <= 0) {
    console.log("[market-hours-quotes] refresh disabled by interval");
    return;
  }
  console.log(`[market-hours-quotes] quote refresh every ${marketHoursQuoteRefreshIntervalMinutes} minutes during India 09:15-15:30 IST and US 09:30-16:00 ET`);
  marketHoursQuoteRefreshTimer = setInterval(
    () => runMarketHoursQuoteRefresh("market-hours"),
    marketHoursQuoteRefreshIntervalMinutes * 60 * 1000,
  );
  if (!startupSyncDisabled) setTimeout(() => runMarketHoursQuoteRefresh("startup-market-hours"), 0);
}

async function runNewsRefresh(trigger) {
  if (newsRefreshDisabled) return;
  const openMarkets = [
    isIndiaMarketOpen() ? "IN" : null,
    isUsMarketOpen() ? "US" : null,
  ].filter(Boolean);
  if (openMarkets.length === 0) {
    console.log(`[news-intelligence] skipping ${trigger}; India and US markets are closed`);
    return;
  }
  if (newsRefreshPromise) {
    console.log(`[news-intelligence] skipping ${trigger}; prior refresh still running`);
    return newsRefreshPromise;
  }
  newsRefreshPromise = (async () => {
    await waitForApp();
    if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
    for (const market of openMarkets) {
      const url = new URL("http://127.0.0.1:3000/api/cron/news-intelligence");
      url.searchParams.set("market", market);
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`${market} news refresh failed (${response.status}): ${body}`);
      console.log(`[news-intelligence] ${trigger} ${market} completed: ${body}`);
    }
  })()
    .catch((error) => console.error(`[news-intelligence] ${trigger} failed: ${error.message}`))
    .finally(() => { newsRefreshPromise = null; });
  return newsRefreshPromise;
}

function scheduleNewsRefresh() {
  if (newsRefreshDisabled || !Number.isFinite(newsRefreshIntervalMinutes) || newsRefreshIntervalMinutes <= 0) {
    console.log("[news-intelligence] recurring refresh disabled");
    return;
  }
  console.log(`[news-intelligence] refresh every ${newsRefreshIntervalMinutes} minutes during India 09:15-15:30 IST and US 09:30-16:00 ET`);
  newsRefreshTimer = setInterval(() => runNewsRefresh("recurring"), newsRefreshIntervalMinutes * 60 * 1000);
  if (!startupSyncDisabled) setTimeout(() => runNewsRefresh("startup"), 5_000);
}

async function runMobileAlerts(trigger) {
  if (mobileAlertsDisabled) return;
  const openMarkets = [isIndiaMarketOpen() ? "IN" : null, isUsMarketOpen() ? "US" : null].filter(Boolean);
  if (openMarkets.length === 0) {
    console.log(`[mobile-alerts] skipping ${trigger}; India and US markets are closed`);
    return;
  }
  if (mobileAlertPromise) {
    console.log(`[mobile-alerts] skipping ${trigger}; prior check still running`);
    return mobileAlertPromise;
  }
  mobileAlertPromise = (async () => {
    await waitForApp();
    if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
    for (const market of openMarkets) {
      const url = new URL("http://127.0.0.1:3000/api/cron/mobile-alerts");
      url.searchParams.set("market", market);
      const response = await fetch(url, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
      const body = await response.text();
      if (!response.ok) throw new Error(`${market} mobile alerts failed (${response.status}): ${body}`);
      console.log(`[mobile-alerts] ${trigger} ${market} completed: ${body}`);
    }
  })().catch((error) => console.error(`[mobile-alerts] ${trigger} failed: ${error.message}`))
    .finally(() => { mobileAlertPromise = null; });
  return mobileAlertPromise;
}

const trendContinuationRunner = createWatchedChildRunner({
  name: "trend-continuation",
  spawnFn: spawn,
  command: python,
  cwd: root,
  env: process.env,
  activeChildren: trendContinuationChildren,
  isShuttingDown: () => shuttingDown,
  defaultTimeoutMs: trendContinuationTimeoutMs,
  sigkillGraceMs: 5_000,
});

const sectorThrustRunner = createWatchedChildRunner({
  name: "sector-thrust",
  spawnFn: spawn,
  command: python,
  cwd: root,
  env: process.env,
  activeChildren: sectorThrustChildren,
  isShuttingDown: () => shuttingDown,
  defaultTimeoutMs: sectorThrustTimeoutMs,
  sigkillGraceMs: 5_000,
});

async function runTrendContinuation(trigger) {
  if (trendContinuationDisabled || !isIndiaMarketOpen() || !existsSync(trendContinuationPipeline)) return;
  return trendContinuationRunner.run({
    key: "IN",
    args: [trendContinuationPipeline, "--market", "IN"],
    label: trigger,
    timeoutMs: trendContinuationTimeoutMs,
  });
}

function scheduleTrendContinuation() {
  if (trendContinuationDisabled || !Number.isFinite(trendContinuationIntervalMinutes) || trendContinuationIntervalMinutes <= 0) {
    console.log("[trend-continuation] recurring scan disabled");
    return;
  }
  console.log(`[trend-continuation] Python observation scan every ${trendContinuationIntervalMinutes} minutes during India market hours (timeout ${trendContinuationTimeoutMs / 1000}s)`);
  trendContinuationTimer = setInterval(() => runTrendContinuation("recurring").catch((error) => console.error(`[trend-continuation] recurring failed: ${error.message}`)), trendContinuationIntervalMinutes * 60 * 1000);
  if (!startupSyncDisabled) setTimeout(() => runTrendContinuation("startup").catch((error) => console.error(`[trend-continuation] startup failed: ${error.message}`)), 8_000);
}

async function runSectorThrust(trigger, mode = "LIVE") {
  if (sectorThrustDisabled || !python || !existsSync(sectorThrustPipeline)) return;
  if (mode === "LIVE") {
    if (!isIndiaMarketOpen()) return;
    // Begin live Sector Thrust 15 minutes after India open (09:30 IST)
    const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const mins = nowIst.getHours() * 60 + nowIst.getMinutes();
    if (mins < 9 * 60 + 30) return;
  }
  return sectorThrustRunner.run({
    key: "IN",
    args: [sectorThrustPipeline, "--market", "IN", "--mode", mode],
    label: `${trigger} (${mode})`,
    timeoutMs: sectorThrustTimeoutMs,
  });
}

function scheduleSectorThrust() {
  if (sectorThrustDisabled || !Number.isFinite(sectorThrustIntervalMinutes) || sectorThrustIntervalMinutes <= 0) {
    console.log("[sector-thrust] recurring scan disabled");
    return;
  }
  console.log(`[sector-thrust] India Python scan every ${sectorThrustIntervalMinutes} minutes during market hours`);
  sectorThrustTimer = setInterval(
    () => {
      runSectorThrust("recurring", "LIVE").catch((error) => console.error(`[sector-thrust] recurring failed: ${error.message}`));
    },
    sectorThrustIntervalMinutes * 60 * 1000,
  );
}

function stopSectorThrust(signal) {
  if (sectorThrustTimer) clearInterval(sectorThrustTimer);
  sectorThrustTimer = null;
  sectorThrustRunner.stopAll(signal);
}

function runCorporateActionsSync(date, scope = "nightly") {
  return new Promise((resolveRun, rejectRun) => {
    let killTimer = null;
    const timeoutMs = scope === "full" ? Math.max(corporateActionsTimeoutMs, 25 * 60 * 1000) : corporateActionsTimeoutMs;
    const child = spawn(python, [corporateActionsPipeline, "--scope", scope], { cwd: root, env: process.env, stdio: "inherit" });
    corporateActionsChild = child;
    const killer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 5_000);
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(killer);
      if (killTimer) clearTimeout(killTimer);
      corporateActionsChild = null;
      rejectRun(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(killer);
      if (killTimer) clearTimeout(killTimer);
      corporateActionsChild = null;
      if (code === 0 && !signal) resolveRun({ ran: true });
      else if (shuttingDown) resolveRun({ ran: false });
      else rejectRun(new Error(`corporate actions sync (${date}, ${scope}) exited ${signal ?? code}`));
    });
  });
}

function scheduleCorporateActionsSync() {
  if (corporateActionsDisabled || !python || !existsSync(corporateActionsPipeline)) return;
  console.log("[corporate-actions] split/bonus refresh nightly 22:30-23:45 IST (priority+unchecked; full sweep Sundays)");
  corporateActionsTimer = setInterval(() => {
    if (shuttingDown || corporateActionsChild) return;
    const now = new Date();
    const date = planDailyJob({
      now,
      lastCompletedDate: lastCorporateActionsDate,
      attemptsDate: corporateActionsAttemptsDate,
      attempts: corporateActionsAttempts,
      startMinute: 22 * 60 + 30,
      endMinute: 23 * 60 + 45,
    });
    if (!date) return;
    const weekdayIst = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(now);
    const scope = weekdayIst === "Sun" ? "full" : "nightly";
    if (corporateActionsAttemptsDate !== date) {
      corporateActionsAttemptsDate = date;
      corporateActionsAttempts = 0;
    }
    corporateActionsAttempts += 1;
    runCorporateActionsSync(date, scope)
      .then((res) => {
        if (res?.ran) lastCorporateActionsDate = date;
      })
      .catch((error) => console.error(`[corporate-actions] ${error.message}`));
  }, 5 * 60 * 1000);
}

function stopCorporateActionsSync(signal) {
  if (corporateActionsTimer) clearInterval(corporateActionsTimer);
  corporateActionsTimer = null;
  if (corporateActionsChild) corporateActionsChild.kill(signal);
}

function scheduleTradeRecovery() {
  if (!python || !existsSync(tradeRecoveryPipeline) || process.env.TRADE_RECOVERY_DISABLED === "1") return;
  tradeRecoveryTimer = setInterval(() => {
    if (shuttingDown) return;
    for (const market of ["IN", "US"]) {
      if (!isMarketOpenNow(market)) continue;
      runTradeRecovery(market, "LIVE", "recurring").catch((error) =>
        console.error(`[trade-recovery] ${market}: ${error.message}`),
      );
    }
  }, 5 * 60 * 1000);
}

function stopTradeRecovery(signal) {
  if (tradeRecoveryTimer) clearInterval(tradeRecoveryTimer);
  for (const child of tradeRecoveryChildren.values()) child.kill(signal);
}

function scheduleMobileAlerts() {
  if (mobileAlertsDisabled || !Number.isFinite(mobileAlertIntervalMinutes) || mobileAlertIntervalMinutes <= 0) {
    console.log("[mobile-alerts] recurring checks disabled");
    return;
  }
  console.log(`[mobile-alerts] trade-state checks every ${mobileAlertIntervalMinutes} minutes during open markets`);
  mobileAlertTimer = setInterval(() => runMobileAlerts("recurring"), mobileAlertIntervalMinutes * 60 * 1000);
  if (!startupSyncDisabled) setTimeout(() => runMobileAlerts("startup"), 10_000);
}

async function runGmailDisclosureSync(trigger) {
  if (gmailDisclosureSyncDisabled) return;
  if (gmailDisclosurePromise) {
    console.log(`[gmail-disclosures] skipping ${trigger}; prior scan still running`);
    return gmailDisclosurePromise;
  }
  gmailDisclosurePromise = (async () => {
    await waitForApp();
    if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
    const response = await fetch("http://127.0.0.1:3000/api/cron/gmail-disclosures", {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Gmail disclosure scan failed (${response.status}): ${body}`);
    console.log(`[gmail-disclosures] ${trigger} completed: ${body}`);
  })()
    .catch((error) => console.error(`[gmail-disclosures] ${trigger} failed: ${error.message}`))
    .finally(() => { gmailDisclosurePromise = null; });
  return gmailDisclosurePromise;
}

function scheduleGmailDisclosureSync() {
  if (
    gmailDisclosureSyncDisabled ||
    !Number.isFinite(gmailDisclosureSyncIntervalHours) ||
    gmailDisclosureSyncIntervalHours <= 0
  ) {
    console.log("[gmail-disclosures] recurring discovery disabled");
    return;
  }
  console.log(`[gmail-disclosures] inbox discovery every ${gmailDisclosureSyncIntervalHours} hours`);
  gmailDisclosureTimer = setInterval(
    () => runGmailDisclosureSync("recurring"),
    gmailDisclosureSyncIntervalHours * 60 * 60 * 1000,
  );
  if (!startupSyncDisabled) setTimeout(() => runGmailDisclosureSync("startup"), 15_000);
}

async function runBackfillCron(label) {
  if (backfillDisabled) {
    console.log(`[backfill] ${label} cron disabled; set BACKFILL_CRON_ENABLED=1 to enable`);
    return;
  }
  if (backfillPromise) {
    console.log(`[backfill] skipping ${label}; backfill still running`);
    return backfillPromise;
  }
  backfillPromise = (async () => {
    await waitForApp();
    if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
    console.log(`[backfill] starting ${label} queued OHLCV repair`);
    const response = await fetch("http://127.0.0.1:3000/api/backfill/run?job=cron", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const body = await response.text();
    if (!response.ok && response.status !== 409) throw new Error(`backfill failed (${response.status}): ${body}`);
    console.log(`[backfill] ${label} completed: ${body}`);
  })()
    .catch((error) => console.error(`[backfill] ${label} failed: ${error.message}`))
    .finally(() => {
      backfillPromise = null;
    });
  return backfillPromise;
}

function scheduleBackfillCron() {
  if (backfillDisabled) {
    console.log("[backfill] queued OHLCV cron disabled; set BACKFILL_CRON_ENABLED=1 to enable");
    return;
  }
  const initialClock = istClock();
  if (initialClock.hour >= backfillIndiaHour) lastBackfillIndiaDate = initialClock.date;
  if (initialClock.hour >= backfillUsHour) lastBackfillUsDate = initialClock.date;
  console.log(`[backfill] queued OHLCV checks after ${backfillIndiaHour}:00 IST and ${backfillUsHour}:00 IST`);
  if (!startupSyncDisabled) setTimeout(() => runBackfillCron("startup"), 45_000);
  backfillTimer = setInterval(() => {
    const clock = istClock();
    if (clock.hour >= backfillIndiaHour && lastBackfillIndiaDate !== clock.date) {
      lastBackfillIndiaDate = clock.date;
      runBackfillCron("india-close");
    }
    if (clock.hour >= backfillUsHour && lastBackfillUsDate !== clock.date) {
      lastBackfillUsDate = clock.date;
      runBackfillCron("us-close");
    }
  }, 60 * 1000);
}

/** Run the digest. Resolves true only when the endpoint reported success, so the
 *  caller can decide whether the day is done or a retry is still owed. */
async function runEmailDigest(label) {
  if (emailDigestDisabled) {
    console.log(`[email-digest] ${label} disabled by EMAIL_DIGEST_CRON_DISABLED=1`);
    return false;
  }
  if (emailDigestPromise) {
    console.log(`[email-digest] skipping ${label}; a send is still running`);
    return emailDigestPromise;
  }
  emailDigestPromise = (async () => {
    await waitForApp();
    if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
    console.log(`[email-digest] starting digest send (${label})`);
    const response = await fetch("http://127.0.0.1:3000/api/cron/send-email-digest", {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`email digest failed (${response.status}): ${body}`);
    // The route returns 200 with status "partial" when some recipients failed
    // (e.g. SMTP unreachable). Treat anything short of a clean success as a
    // failure so the retry path engages.
    let payload = null;
    try { payload = JSON.parse(body); } catch { /* non-JSON body — treat as failure below */ }
    if (!payload || payload.status !== "success") {
      throw new Error(`email digest did not fully succeed: ${body}`);
    }
    console.log(`[email-digest] ${label} completed: ${body}`);
    return true;
  })()
    .catch((error) => {
      console.error(`[email-digest] ${label} failed: ${error.message}`);
      return false;
    })
    .finally(() => {
      emailDigestPromise = null;
    });
  return emailDigestPromise;
}

function emailDigestTargetMinutes() {
  return emailDigestHour * 60 + emailDigestMinute;
}

/** IST date (YYYY-MM-DD) of the most recent successful digest send, or null. */
async function lastDigestSendDateIst() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return null;
  const client = new Client({
    connectionString: databaseUrl,
    ssl: /127\.0\.0\.1|localhost/.test(databaseUrl) ? false : { rejectUnauthorized: false },
  });
  try {
    await client.connect();
    const res = await client.query(
      `select max(last_sent_at) as last_sent from public.email_preferences where enabled = true`,
    );
    const lastSent = res.rows[0]?.last_sent;
    if (!lastSent) return null;
    return new Date(new Date(lastSent).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  } catch (error) {
    console.error(`[email-digest] could not read last send time: ${error.message}`);
    return null;
  } finally {
    await client.end().catch(() => {});
  }
}

function scheduleEmailDigest() {
  if (emailDigestDisabled) {
    console.log("[email-digest] daily digest disabled; set EMAIL_DIGEST_CRON_DISABLED=1 to keep off");
    return;
  }
  const hh = String(emailDigestHour).padStart(2, "0");
  const mm = String(emailDigestMinute).padStart(2, "0");
  console.log(`[email-digest] daily digest scheduled for ${hh}:${mm} IST`);

  // Seed "already sent today" from the DB rather than assuming it. A machine that
  // was asleep/offline at the target time still gets its digest on the next start
  // (catch-up), while a plain restart after a successful send does not re-send.
  (async () => {
    const sentDate = await lastDigestSendDateIst();
    const clock = istClock();
    if (sentDate === clock.date) {
      lastEmailDigestDate = clock.date;
      console.log("[email-digest] already sent today; next send tomorrow");
    } else if (clock.hour * 60 + clock.minute >= emailDigestTargetMinutes()) {
      console.log("[email-digest] missed today's window — sending catch-up digest now");
    }
  })();

  emailDigestTimer = setInterval(() => {
    const clock = istClock();
    const nowMinutes = clock.hour * 60 + clock.minute;
    if (nowMinutes < emailDigestTargetMinutes()) return; // before the send time
    if (lastEmailDigestDate === clock.date) return;      // already sent today

    // New day → reset the attempt budget.
    if (emailDigestAttemptDate !== clock.date) {
      emailDigestAttemptDate = clock.date;
      emailDigestAttempts = 0;
      emailDigestNextRetryAt = 0;
    }
    if (emailDigestAttempts >= emailDigestMaxAttempts) return; // gave up for today
    if (Date.now() < emailDigestNextRetryAt) return;           // backing off

    emailDigestAttempts += 1;
    emailDigestNextRetryAt = Date.now() + emailDigestRetryMs;
    const label = emailDigestAttempts === 1 ? "daily" : `retry ${emailDigestAttempts}/${emailDigestMaxAttempts}`;
    runEmailDigest(label).then((ok) => {
      if (ok) {
        lastEmailDigestDate = clock.date; // only a clean success closes the day
      } else if (emailDigestAttempts >= emailDigestMaxAttempts) {
        console.error(`[email-digest] giving up for ${clock.date} after ${emailDigestAttempts} attempts`);
      }
    });
  }, 60 * 1000);
}

function runYahooNseSync(trigger) {
  if (syncDisabled) {
    console.log(`[nse-sync] ${trigger} sync disabled by NSE_SYNC_DISABLED=1`);
    return;
  }
  if (!python) {
    console.error("[nse-sync] no Python executable found");
    return;
  }
  if (syncChild) {
    console.log(`[nse-sync] skipping ${trigger}; another sync is still running`);
    return;
  }

  console.log(`[nse-sync] starting ${trigger} incremental update`);
  const args = [pipeline, "--sleep", syncSleep];
  if (process.env.NSE_SYNC_SYMBOLS) args.push("--symbols", process.env.NSE_SYNC_SYMBOLS);
  if (process.env.NSE_SYNC_LIMIT) args.push("--limit", process.env.NSE_SYNC_LIMIT);
  if (process.env.NSE_SYNC_DRY_RUN === "1") args.push("--dry-run");
  syncChild = spawn(
    python,
    args,
    { cwd: root, env: process.env, stdio: "inherit" },
  );
  syncChild.on("error", (error) => {
    console.error(`[nse-sync] unable to start: ${error.message}`);
  });
  syncChild.on("close", async (code, signal) => {
    syncChild = null;
    if (signal) console.log(`[nse-sync] stopped by ${signal}`);
    else if (code === 0) {
      console.log(`[nse-sync] ${trigger} update completed`);
      runMarketRefresh(`${trigger} post-sync`);
    }
    else console.error(`[nse-sync] ${trigger} update failed with exit code ${code}`);
    if (!signal) await runFundamentals(trigger);
  });
}

// After the close, replace the session's provisional one-minute bars with Breeze's
// own candles. Runs beside the Bhavcopy fallback rather than ahead of it: it takes
// several minutes of paced requests and nothing in the EOD chain waits on it.
function runBreezeIntradaySync(trigger) {
  if (!python || process.env.BREEZE_INTRADAY_DISABLED === "1" || !existsSync(breezeIntradayPipeline)) return;
  if (breezeIntradayChild) {
    console.log(`[breeze-intraday] skipping ${trigger}; a prior run is still going`);
    return;
  }
  console.log(`[breeze-intraday] starting ${trigger} one-minute candle load`);
  breezeIntradayChild = spawn(python, [breezeIntradayPipeline], { cwd: root, env: process.env, stdio: "inherit" });
  breezeIntradayChild.once("error", (error) => {
    console.error(`[breeze-intraday] unable to start: ${error.message}`);
  });
  breezeIntradayChild.once("close", (code, signal) => {
    breezeIntradayChild = null;
    if (code !== 0 || signal) console.warn(`[breeze-intraday] ${trigger} did not finish (${signal ?? `exit ${code}`})`);
    else if (existsSync(sessionVolumeCurvePipeline)) {
      const curve = spawn(python, [sessionVolumeCurvePipeline, "--market", "IN", "--activate"], {
        cwd: root, env: process.env, stdio: "inherit",
      });
      curve.once("error", (error) => console.warn(`[volume-curve] unable to start: ${error.message}`));
    }
  });
}

function runBreezeHistoryFirst(trigger) {
  if (!python || process.env.BREEZE_HISTORY_DISABLED === "1") {
    console.log(`[breeze-history] ${trigger} primary unavailable; continuing to Bhavcopy fallback`);
    return Promise.resolve(false);
  }
  return new Promise((resolveRun) => {
    console.log(`[breeze-history] starting ${trigger} primary OHLCV update`);
    const child = spawn(python, [
      breezeHistoryPipeline,
      "--limit", breezeHistoryLimit,
      "--days", breezeHistoryDays,
      "--sleep", breezeHistorySleep,
    ], { cwd: root, env: process.env, stdio: "inherit" });
    child.once("error", (error) => {
      console.error(`[breeze-history] unable to start: ${error.message}; continuing to Bhavcopy fallback`);
      resolveRun(false);
    });
    child.once("close", (code, signal) => {
      if (signal || code !== 0) {
        console.warn(`[breeze-history] primary unavailable (${signal ?? `exit ${code}`}); continuing to Bhavcopy fallback`);
        resolveRun(false);
        return;
      }
      console.log(`[breeze-history] ${trigger} primary OHLCV update completed`);
      resolveRun(true);
    });
  });
}

async function runBhavcopyNseSyncWithRetry(trigger, maxRetries = 2) {
  const t0 = Date.now();
  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (shuttingDown) return false;
    try {
      await waitForApp();
      if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");

      const runExchangeBhavcopy = async (exchange, path) => {
        const url = new URL(`http://127.0.0.1:3000${path}`);
        url.searchParams.set("maxSessions", nseBhavcopyMaxSessions);
        console.log(
          `[nse-sync] starting ${trigger} ${exchange} bhavcopy OHLCV update (max ${nseBhavcopyMaxSessions} sessions)`,
        );
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
        });
        const body = await response.text();
        if (!response.ok) throw new Error(`${exchange} bhavcopy update failed (${response.status}): ${body}`);
        console.log(`[nse-sync] ${trigger} ${exchange} bhavcopy update completed: ${body}`);
      };

      await runBreezeHistoryFirst(trigger);
      runBreezeIntradaySync(trigger);
      console.log(
        `[nse-sync] ${trigger} India OHLCV fallback: Bhavcopy fills instruments not resolved by Breeze; Yahoo/Google remain queued repair fallback`,
      );
      await runExchangeBhavcopy("NSE", "/api/cron/backfill-nse");
      await runExchangeBhavcopy("BSE", "/api/cron/backfill-bse");

      const durationMs = Date.now() - t0;
      recordSyncJob(`nse-sync/${trigger}`, "ok", null, attempt, durationMs);
      return true;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);

      if (attempt < maxRetries) {
        const backoffMs = 1000 * Math.pow(2, attempt - 1); // 1s, 2s, 4s...
        console.warn(
          `[nse-sync] ${trigger} attempt ${attempt} failed: ${lastError}. Retrying in ${Math.round(backoffMs)}ms...`,
        );
        await sleep(backoffMs);
      }
    }
  }

  const durationMs = Date.now() - t0;
  recordSyncJob(`nse-sync/${trigger}`, "error", lastError, maxRetries, durationMs);
  console.error(`[nse-sync] ${trigger} failed after ${maxRetries} attempts: ${lastError}`);
  return false;
}

function runBhavcopyNseSync(trigger) {
  if (syncDisabled) {
    console.log(`[nse-sync] ${trigger} sync disabled by NSE_SYNC_DISABLED=1`);
    recordSyncJob(`nse-sync/${trigger}`, "skipped", "disabled");
    return syncPromise;
  }
  if (syncPromise) {
    console.log(`[nse-sync] skipping ${trigger}; another sync is still running`);
    return syncPromise;
  }

  syncPromise = (async () => {
    const success = await runBhavcopyNseSyncWithRetry(trigger, 2);
    if (success) {
      runMarketRefresh(`${trigger} post-sync`);
    }
    return success;
  })()
    .catch((error) => {
      console.error(`[nse-sync] ${trigger} fatal error: ${error.message}`);
      recordSyncJob(`nse-sync/${trigger}`, "error", error.message);
      return false;
    })
    .finally(async () => {
      syncPromise = null;
      await runFundamentals(trigger);
    });
  return syncPromise;
}

function runSync(trigger) {
  if (nseSyncProvider === "yahoo" || nseSyncProvider === "yfinance") {
    return runYahooNseSync(trigger);
  }
  if (nseSyncProvider !== "bhavcopy") {
    console.warn(`[nse-sync] unknown NSE_SYNC_PROVIDER=${nseSyncProvider}; using bhavcopy`);
  }
  return runBhavcopyNseSync(trigger);
}

async function runFundamentals(trigger) {
  if (shuttingDown) return;
  if (fundamentalsDisabled) {
    console.log(`[fundamentals] ${trigger} sync disabled by FUNDAMENTALS_SYNC_DISABLED=1`);
    recordSyncJob(`fundamentals/${trigger}`, "skipped", "disabled");
    await runUSFundamentals(trigger);
    return;
  }
  if (!python || fundamentalsChild) {
    if (fundamentalsChild) console.log(`[fundamentals] skipping ${trigger}; sync still running`);
    return;
  }

  // Check if upstream NSE sync succeeded before running fundamentals
  // Fundamentals depends on fresh OHLCV data
  const nseHealth = await isUpstreamSyncHealthy("backfill-nse", 24);
  const bseHealth = await isUpstreamSyncHealthy("backfill-bse", 24);
  if (!nseHealth || !bseHealth) {
    console.log(
      `[fundamentals] skipping ${trigger}; upstream OHLCV sync unhealthy (NSE: ${nseHealth ? "✓" : "✗"}, BSE: ${bseHealth ? "✓" : "✗"})`
    );
    recordSyncJob(
      `fundamentals/${trigger}`,
      "skipped",
      `upstream unhealthy (NSE: ${nseHealth ? "ok" : "error"}, BSE: ${bseHealth ? "ok" : "error"})`
    );
    await runUSFundamentals(trigger);
    return;
  }
  const pipelinePath = resolve(root, "pipelines/stock_fundamentals_sync.py");
  const args = [pipelinePath, "--sleep", fundamentalsSleep];
  if (process.env.FUNDAMENTALS_SYNC_SYMBOLS) {
    args.push("--symbols", process.env.FUNDAMENTALS_SYNC_SYMBOLS);
  }
  args.push("--limit", fundamentalsLimit);
  if (process.env.FUNDAMENTALS_SYNC_DRY_RUN === "1") args.push("--dry-run");

  console.log(`[fundamentals] starting ${trigger} incremental update`);
  fundamentalsChild = spawn(python, args, { cwd: root, env: process.env, stdio: "inherit" });
  fundamentalsChild.on("error", (error) => {
    console.error(`[fundamentals] unable to start: ${error.message}`);
    recordSyncJob(`fundamentals/${trigger}`, "error", error.message);
  });
  fundamentalsChild.on("close", (code, signal) => {
    fundamentalsChild = null;
    if (signal) {
      console.log(`[fundamentals] stopped by ${signal}`);
      recordSyncJob(`fundamentals/${trigger}`, "error", `stopped by ${signal}`);
    } else if (code === 0) {
      console.log(`[fundamentals] ${trigger} update completed`);
      recordSyncJob(`fundamentals/${trigger}`, "ok");
    } else {
      console.error(`[fundamentals] ${trigger} update failed with exit code ${code}`);
      recordSyncJob(`fundamentals/${trigger}`, "error", `exit code ${code}`);
    }
    if (!signal) runUSFundamentals(trigger);
  });
}

function runUSHistory(trigger) {
  if (usHistoryDisabled) {
    console.log(`[us-history] ${trigger} sync disabled by US_HISTORY_SYNC_DISABLED=1`);
    return Promise.resolve();
  }
  if (!python) {
    console.error("[us-history] no Python executable found");
    return Promise.resolve();
  }
  if (usHistoryChild) {
    console.log(`[us-history] skipping ${trigger}; sync still running`);
    return Promise.resolve();
  }

  const args = [
    usHistoryPipeline,
    "--limit",
    usHistoryLimit,
    "--min-bars",
    usHistoryMinBars,
    "--sleep",
    usHistorySleep,
  ];
  if (process.env.US_HISTORY_SYMBOLS) args.push("--symbols", process.env.US_HISTORY_SYMBOLS);
  if (process.env.US_HISTORY_DRY_RUN === "1") args.push("--dry-run");
  if (process.env.US_HISTORY_FORCE_FULL === "1") args.push("--force-full");

  return new Promise((resolveRun) => {
    console.log(`[us-history] starting ${trigger} OHLCV coverage update`);
    usHistoryChild = spawn(
      python,
      args,
      { cwd: root, env: process.env, stdio: "inherit" },
    );
    usHistoryChild.on("error", (error) => {
      console.error(`[us-history] unable to start: ${error.message}`);
      usHistoryChild = null;
      resolveRun();
    });
    usHistoryChild.on("close", (code, signal) => {
      usHistoryChild = null;
      if (signal) console.log(`[us-history] stopped by ${signal}`);
      else if (code === 0) console.log(`[us-history] ${trigger} update completed`);
      else console.error(`[us-history] ${trigger} update failed with exit code ${code}`);
      resolveRun();
    });
  });
}

async function runUSYahooFundamentals(trigger) {
  if (shuttingDown) return;
  if (usFundamentalsDisabled) {
    console.log(`[us-fundamentals] ${trigger} sync disabled by US_FUNDAMENTALS_SYNC_DISABLED=1`);
    recordSyncJob(`us-fundamentals/${trigger}`, "skipped", "disabled");
    return;
  }
  if (!python || usFundamentalsChild) {
    if (usFundamentalsChild) {
      console.log(`[us-fundamentals] skipping ${trigger}; sync still running`);
    }
    return;
  }

  // Check if upstream US history sync succeeded
  // US fundamentals depends on fresh US OHLCV data
  const usHistoryHealth = await isUpstreamSyncHealthy("backfill-us", 24);
  if (!usHistoryHealth) {
    console.log(
      `[us-fundamentals] skipping ${trigger}; upstream US OHLCV sync unhealthy`
    );
    recordSyncJob(
      `us-fundamentals/${trigger}`,
      "skipped",
      "upstream US history unhealthy"
    );
    return;
  }

  const args = [
    usPipeline,
    "--fundamentals-only",
    "--fundamentals-limit",
    usFundamentalsLimit,
    "--stale-days",
    usFundamentalsStaleDays,
    "--sleep",
    usSyncSleep,
  ];
  if (process.env.US_FUNDAMENTALS_SYMBOLS) {
    args.push("--symbols", process.env.US_FUNDAMENTALS_SYMBOLS);
  }
  if (process.env.US_FUNDAMENTALS_DRY_RUN === "1") args.push("--dry-run");

  console.log(`[us-fundamentals] starting ${trigger} incremental update`);
  usFundamentalsChild = spawn(
    python,
    args,
    { cwd: root, env: process.env, stdio: "inherit" },
  );
  usFundamentalsChild.on("error", (error) => {
    console.error(`[us-fundamentals] unable to start: ${error.message}`);
  });
  usFundamentalsChild.on("close", (code, signal) => {
    usFundamentalsChild = null;
    if (signal) console.log(`[us-fundamentals] stopped by ${signal}`);
    else if (code === 0) console.log(`[us-fundamentals] ${trigger} update completed`);
    else console.error(`[us-fundamentals] ${trigger} update failed with exit code ${code}`);
  });
}

async function runUSFundamentals(trigger) {
  if (shuttingDown) return;
  if (usSecFundamentalsDisabled) {
    console.log(`[sec-edgar] ${trigger} sync disabled by US_SEC_FUNDAMENTALS_SYNC_DISABLED=1`);
    recordSyncJob(`sec-edgar/${trigger}`, "skipped", "disabled");
    await runUSYahooFundamentals(trigger);
    return;
  }
  if (!python || usSecFundamentalsChild) {
    if (usSecFundamentalsChild) console.log(`[sec-edgar] skipping ${trigger}; sync still running`);
    return;
  }
  const args = [
    usSecFundamentalsPipeline,
    "--limit", usSecFundamentalsLimit,
    "--stale-days", usSecFundamentalsStaleDays,
    "--sleep", usSecFundamentalsSleep,
  ];
  console.log(`[sec-edgar] starting ${trigger} authoritative US fundamentals update`);
  usSecFundamentalsChild = spawn(python, args, { cwd: root, env: process.env, stdio: "inherit" });
  usSecFundamentalsChild.on("error", (error) => {
    console.error(`[sec-edgar] unable to start: ${error.message}`);
  });
  usSecFundamentalsChild.on("close", (code, signal) => {
    usSecFundamentalsChild = null;
    if (signal) console.log(`[sec-edgar] stopped by ${signal}`);
    else if (code === 0) console.log(`[sec-edgar] ${trigger} update completed`);
    else console.error(`[sec-edgar] ${trigger} update failed with exit code ${code}`);
    if (!signal) runUSYahooFundamentals(trigger);
  });
}

function millisecondsUntilNextIstRun() {
  return millisecondsUntilNextIstTime(syncHour, syncMinute);
}

function millisecondsUntilNextIstTime(hour, minute) {
  const now = new Date();
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const targetAsUtc = Date.UTC(
    istNow.getUTCFullYear(),
    istNow.getUTCMonth(),
    istNow.getUTCDate(),
    hour,
    minute,
  );
  let target = targetAsUtc - IST_OFFSET_MS;
  if (target <= now.getTime()) target += 24 * 60 * 60 * 1000;
  return target - now.getTime();
}

let corporateResultsChild = null;
let shareholdingChild = null;

function runShareholdingSync(trigger) {
  if (process.env.SHAREHOLDING_SYNC_DISABLED === "1" || !python || shareholdingChild || shuttingDown) return;
  const started = Date.now();
  shareholdingChild = spawn(python, [shareholdingPipeline, "--days", process.env.SHAREHOLDING_SYNC_DAYS ?? "120"],
    { cwd: root, env: process.env, stdio: "inherit", timeout: 60 * 60_000 });
  shareholdingChild.once("error", (error) => recordSyncJob(`shareholding/${trigger}`, "error", error.message));
  shareholdingChild.once("close", (code, signal) => {
    shareholdingChild = null;
    const ok = code === 0 && !signal;
    recordSyncJob(`shareholding/${trigger}`, ok ? "ok" : "error", ok ? null : `exit ${signal ?? code}`, 1, Date.now() - started);
  });
}

function scheduleShareholdingSync() {
  setTimeout(() => {
    runShareholdingSync("daily");
    scheduleShareholdingSync();
  }, millisecondsUntilNextIstTime(19, 15));
}

/** Results-date calendar for the Armed Swing entry blackout. Assets without a recent
 *  successful check are treated as unverified by the app, so a skipped run fails closed. */
function runCorporateResultsStep(name, args, next) {
  const started = Date.now();
  corporateResultsChild = spawn(python, [corporateResultsPipeline, ...args],
    { cwd: root, env: process.env, stdio: "inherit", timeout: 60 * 60_000 });
  corporateResultsChild.once("error", (error) => recordSyncJob(name, "error", error.message));
  corporateResultsChild.once("close", (code, signal) => {
    corporateResultsChild = null;
    const ok = code === 0 && !signal;
    recordSyncJob(name, ok ? "ok" : "error", ok ? null : `exit ${signal ?? code}`, 1, Date.now() - started);
    if (next && !shuttingDown) next();
  });
}

/** Official NSE event calendar first (complete, authoritative for its window, trusted only on
 *  its own IST date), then the Yahoo rotation as a secondary source. Either failing leaves the
 *  affected stocks unverified, so entries fail closed. */
function runCorporateResults(trigger) {
  if (process.env.CORPORATE_RESULTS_SYNC_DISABLED === "1" || !python || corporateResultsChild || shuttingDown) return;
  const yahoo = () => runCorporateResultsStep(`corporate-results/${trigger}`,
    ["--market", "IN", "--limit", process.env.CORPORATE_RESULTS_SYNC_LIMIT ?? "1000"]);
  if (process.env.NSE_EVENT_CALENDAR_DISABLED === "1") return yahoo();
  runCorporateResultsStep(`nse-event-calendar/${trigger}`, ["--fetch-nse-calendar"], yahoo);
}

/** NSE only (US Armed Swing is fail-closed). Two runs a day of up to 1,000 checks each, skipping
 *  anything checked in the last 20 hours, cycle all of NSE in about a day and refresh the Armed
 *  shortlist before the open (07:00) and after the close (17:00). */
function scheduleCorporateResults(hour, minute, trigger) {
  setTimeout(() => {
    runCorporateResults(trigger);
    scheduleCorporateResults(hour, minute, trigger);
  }, millisecondsUntilNextIstTime(hour, minute));
}

function scheduleDailyAmfiSync() {
  if (amfiSyncDisabled) {
    console.log("[amfi-master] daily sync disabled");
    return;
  }
  if (!Number.isFinite(amfiSyncHour) || !Number.isFinite(amfiSyncMinute)) {
    console.error("[amfi-master] daily sync disabled; invalid AMFI_SCHEME_SYNC_HOUR_IST or AMFI_SCHEME_SYNC_MINUTE_IST");
    return;
  }
  const delay = millisecondsUntilNextIstTime(amfiSyncHour, amfiSyncMinute);
  const nextRun = new Date(Date.now() + delay);
  console.log(
    `[amfi-master] next daily update: ${nextRun.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`,
  );
  amfiDailyTimer = setTimeout(() => {
    runAmfiSchemeMasterSync("daily");
    scheduleDailyAmfiSync();
  }, delay);
}

function scheduleDailySync() {
  const delay = millisecondsUntilNextIstRun();
  const nextRun = new Date(Date.now() + delay);
  console.log(
    `[nse-sync] next daily update: ${nextRun.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`,
  );
  dailyTimer = setTimeout(() => {
    const tradingDate = istClock().date;
    if (isTradingDay("IN", tradingDate)) runSync("daily");
    else console.log(`[nse-sync] skipping daily update; ${tradingDate} is not an NSE/BSE trading day`);
    scheduleDailySync();
  }, delay);
}

/** Most recent NSE/BSE trading date expected to be in daily_ohlcv by now. */
function expectedNseBseTradingDate() {
  return latestExpectedSessionDate("IN", new Date(), syncHour * 60 + syncMinute);
}

/** Earliest of the NSE/BSE latest OHLCV bar dates, or null if either has no rows. */
async function latestNseBseBarDate() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return null;
  const client = new Client({
    connectionString: databaseUrl,
    ssl: /127\.0\.0\.1|localhost/.test(databaseUrl) ? false : { rejectUnauthorized: false },
  });
  try {
    await client.connect();
    const res = await client.query(`
      select least(
        (select max(o.date) from public.daily_ohlcv o join public.assets a on a.id = o.asset_id
          where a.country = 'IN' and a.exchange = 'NSE' and a.asset_class = 'STOCK'),
        (select max(o.date) from public.daily_ohlcv o join public.assets a on a.id = o.asset_id
          where a.country = 'IN' and a.exchange = 'BSE' and a.asset_class = 'STOCK')
      )::text as latest
    `);
    return res.rows[0]?.latest ?? null;
  } catch (error) {
    console.error(`[nse-sync] catch-up: could not read latest NSE/BSE bar date: ${error.message}`);
    return null;
  } finally {
    await client.end().catch(() => {});
  }
}

/** Bounded retry watchdog for the scheduled daily bhavcopy sync. Ticks every
 *  nseCatchupRetryMinutes; on a weekday where the DB hasn't caught up to the
 *  expected trading date, re-runs the sync — up to nseCatchupMaxAttempts per
 *  day — instead of silently waiting for tomorrow's single scheduled attempt. */
function scheduleNseCatchup() {
  if (nseCatchupDisabled) {
    console.log("[nse-sync] catch-up watchdog disabled by NSE_CATCHUP_DISABLED=1");
    return;
  }
  console.log(
    `[nse-sync] catch-up watchdog: checks every ${nseCatchupRetryMinutes}min, up to ` +
      `${nseCatchupMaxAttempts} extra attempt(s)/day if bhavcopy hasn't landed by ` +
      `${String(syncHour).padStart(2, "0")}:${String(syncMinute).padStart(2, "0")} IST`,
  );
  nseCatchupTimer = setInterval(async () => {
    const clock = istClock();
    if (!isTradingDay("IN", clock.date)) return; // no bhavcopy expected on weekends or holidays

    if (nseCatchupAttemptDate !== clock.date) {
      nseCatchupAttemptDate = clock.date;
      nseCatchupAttempts = 0;
    }
    if (nseCatchupAttempts >= nseCatchupMaxAttempts) return; // gave up for today

    const expected = expectedNseBseTradingDate();
    const latest = await latestNseBseBarDate();
    if (latest && latest >= expected) return; // already caught up

    nseCatchupAttempts += 1;
    console.log(
      `[nse-sync] catch-up attempt ${nseCatchupAttempts}/${nseCatchupMaxAttempts}: ` +
        `latest=${latest ?? "none"} expected=${expected}`,
    );
    runSync(`catchup-${nseCatchupAttempts}`);
  }, nseCatchupRetryMinutes * 60 * 1000);
}

const nextChild = spawn(
  process.execPath,
  [nextCli, mode, ...process.argv.slice(3)],
  { cwd: root, env: process.env, stdio: "inherit" },
);

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopTradeRecovery(signal);
  stopCorporateActionsSync(signal);
  stopSectorThrust(signal);
  stopEodScheduler();
  if (eodChild) eodChild.kill(signal);
  if (dailyTimer) clearTimeout(dailyTimer);
  if (amfiDailyTimer) clearTimeout(amfiDailyTimer);
  if (nseCatchupTimer) clearInterval(nseCatchupTimer);
  if (marketRefreshTimer) clearInterval(marketRefreshTimer);
  if (marketHoursQuoteRefreshTimer) clearInterval(marketHoursQuoteRefreshTimer);
  if (newsRefreshTimer) clearInterval(newsRefreshTimer);
  if (mobileAlertTimer) clearInterval(mobileAlertTimer);
  trendContinuationRunner.stopAll(signal);
  if (trendContinuationTimer) clearInterval(trendContinuationTimer);
  if (gmailDisclosureTimer) clearInterval(gmailDisclosureTimer);
  if (backfillTimer) clearInterval(backfillTimer);
  if (emailDigestTimer) clearInterval(emailDigestTimer);
  if (breezeRestartTimer) clearTimeout(breezeRestartTimer);
  if (breezeAccountTimer) clearInterval(breezeAccountTimer);
  if (syncChild) syncChild.kill(signal);
  if (fundamentalsChild) fundamentalsChild.kill(signal);
  if (usFundamentalsChild) usFundamentalsChild.kill(signal);
  if (usSecFundamentalsChild) usSecFundamentalsChild.kill(signal);
  if (usHistoryChild) usHistoryChild.kill(signal);
  if (macroChild) macroChild.kill(signal);
  if (amfiChild) amfiChild.kill(signal);
  if (marketRefreshChild) marketRefreshChild.kill(signal);
  if (indiaLiveQuoteChild) indiaLiveQuoteChild.kill(signal);
  if (usLiveQuoteChild) usLiveQuoteChild.kill(signal);
  if (breezeChild) breezeChild.kill(signal);
  if (breezeAccountChild) breezeAccountChild.kill(signal);
  if (breezeIntradayChild) breezeIntradayChild.kill(signal);
  if (breezeAutoBuyChild) breezeAutoBuyChild.kill(signal);
  if (corporateResultsChild) corporateResultsChild.kill(signal);
  if (mlSnapshotChild) mlSnapshotChild.kill(signal);

  // Print startup summary before killing Next.js
  if (syncStats.attempted > 0) {
    printSyncSummary();
  }

  nextChild.kill(signal);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => shutdown(signal));
}

nextChild.on("error", (error) => {
  console.error(`Unable to start Next.js: ${error.message}`);
  shutdown("SIGTERM");
});
nextChild.on("close", (code, signal) => {
  stopTradeRecovery("SIGTERM");
  stopCorporateActionsSync("SIGTERM");
  stopSectorThrust("SIGTERM");
  if (dailyTimer) clearTimeout(dailyTimer);
  if (amfiDailyTimer) clearTimeout(amfiDailyTimer);
  if (nseCatchupTimer) clearInterval(nseCatchupTimer);
  if (marketRefreshTimer) clearInterval(marketRefreshTimer);
  if (marketHoursQuoteRefreshTimer) clearInterval(marketHoursQuoteRefreshTimer);
  if (mobileAlertTimer) clearInterval(mobileAlertTimer);
  trendContinuationRunner.stopAll("SIGTERM");
  if (trendContinuationTimer) clearInterval(trendContinuationTimer);
  if (backfillTimer) clearInterval(backfillTimer);
  if (emailDigestTimer) clearInterval(emailDigestTimer);
  if (syncChild) syncChild.kill("SIGTERM");
  if (fundamentalsChild) fundamentalsChild.kill("SIGTERM");
  if (usFundamentalsChild) usFundamentalsChild.kill("SIGTERM");
  if (usSecFundamentalsChild) usSecFundamentalsChild.kill("SIGTERM");
  if (usHistoryChild) usHistoryChild.kill("SIGTERM");
  if (macroChild) macroChild.kill("SIGTERM");
  if (amfiChild) amfiChild.kill("SIGTERM");
  if (marketRefreshChild) marketRefreshChild.kill("SIGTERM");
  if (indiaLiveQuoteChild) indiaLiveQuoteChild.kill("SIGTERM");
  if (usLiveQuoteChild) usLiveQuoteChild.kill("SIGTERM");
  if (breezeRestartTimer) clearTimeout(breezeRestartTimer);
  if (breezeAccountTimer) clearInterval(breezeAccountTimer);
  if (breezeChild) breezeChild.kill("SIGTERM");
  if (breezeAccountChild) breezeAccountChild.kill("SIGTERM");
  if (breezeAutoBuyChild) breezeAutoBuyChild.kill("SIGTERM");
  if (corporateResultsChild) corporateResultsChild.kill("SIGTERM");
  if (shareholdingChild) shareholdingChild.kill("SIGTERM");
  if (mlSnapshotChild) mlSnapshotChild.kill("SIGTERM");

  // Do not leave the wrapper alive solely because a scheduled promise or an
  // untracked one-shot timer still has a handle. All known children have been
  // signalled above; exiting lets systemd finish the stop without waiting for
  // TimeoutStopSec and prevents an old scheduler from overlapping the restart.
  process.exit(signal ? 1 : (code ?? 1));
});

const refreshedNseCalendar = await refreshMarketHolidays("IN");
try {
  writeFileSync(
    marketCalendarFile,
    JSON.stringify({ market: "IN", holidays: marketHolidayDates("IN"), refreshedAt: new Date().toISOString() }),
  );
} catch (error) {
  console.warn(`[market-calendar] unable to publish runtime holiday snapshot: ${error.message}`);
}
console.log(`[market-calendar] NSE capital-market holidays ${refreshedNseCalendar ? "refreshed" : "using bundled fallback"}`);
scheduleDailySync();
scheduleShareholdingSync();
if (!startupSyncDisabled) setTimeout(() => runShareholdingSync("startup"), 60_000);
async function refreshEodFeatures(market) {
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      process.execPath,
      ["--import", resolve(root, "scripts/ts-alias-hook.mjs"), "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", eodFeaturesRefreshScript, market],
      { cwd: root, env: process.env, stdio: "inherit", timeout: 10 * 60_000 },
    );
    child.once("error", rejectRun);
    child.once("close", (code, signal) => (code === 0 && !signal ? resolveRun() : rejectRun(new Error(`eod features (${market}) exited ${signal ?? code}`))));
  });
}
async function refreshTechnicalScreener(market) {
  const run = (command, args) => new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: root, env: process.env, stdio: "inherit", timeout: 30 * 60_000 });
    child.once("error", rejectRun);
    child.once("close", (code, signal) => code === 0 && !signal ? resolveRun() : rejectRun(new Error(`technical screener exited ${signal ?? code}`)));
  });
  await run(python, [screenerFeaturePipeline, "--market", market, "--incremental"]);
  await run(process.execPath, [screenerRefreshScript, market]);
}
function runEodPython(args) {
  return new Promise((resolveRun, rejectRun) => {
    if (shuttingDown) { rejectRun(new Error("Service is shutting down")); return; }
    const child = spawn(python, args, { cwd: root, env: process.env, stdio: "inherit", timeout: 6 * 60 * 60_000 });
    eodChild = child;
    child.once("error", rejectRun);
    child.once("close", (code, signal) => {
      if (eodChild === child) eodChild = null;
      if (code === 0 && !signal) resolveRun();
      else rejectRun(new Error(`US EOD job exited ${signal ?? code}`));
    });
  });
}
async function refreshStrategyRetrospective(market) {
  if (!python) throw new Error("Python is required for strategy retrospective calculations");
  await runEodPython([strategyRetrospectivePipeline, "--market", market]);
}
async function callForwardTestRoute(query) {
  await waitForApp();
  if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
  const response = await fetch(`http://127.0.0.1:3000/api/cron/forward-test?${query}`, {
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    signal: AbortSignal.timeout(10 * 60_000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`forward test ${query} failed (${response.status}): ${body.slice(0, 400)}`);
  console.log(`[forward-test] ${query} completed: ${body.slice(0, 400)}`);
  return body;
}
async function runForwardTest(market) {
  if (forwardTestDisabled) return;
  await runForwardTestStage({ market, callRoute: callForwardTestRoute });
}
const stopEodScheduler = startEodScheduler({
  databaseUrl: process.env.DATABASE_URL,
  runForwardTest,
  runIndia: async () => {
    if (syncDisabled) throw new Error("NSE_SYNC_DISABLED disables India EOD updates");
    if (!await runBhavcopyNseSync("exchange-close")) throw new Error("India EOD update failed");
    await refreshEodFeatures("IN");
    await refreshTechnicalScreener("IN");
    await runSignalScan();
    await refreshStrategyRetrospective("IN");
  },
  runUS: async () => {
    if (usQuoteDisabled || usHistoryDisabled) throw new Error("US quote/history updates disabled");
    const run = runEodPython;
    // No recurring-job cap: cover the full active universe after US close.
    await run([usPipeline, "--quotes-only", "--quote-batch-size", usQuoteBatchSize,
      "--google-fallback-limit", usGoogleFallbackLimit, "--sleep", usSyncSleep]);
    await run([usHistoryPipeline, "--all-active", "--limit", "100000", "--stale-days", "0",
      "--min-bars", usHistoryMinBars, "--sleep", usHistorySleep]);
    await refreshEodFeatures("US");
    await refreshTechnicalScreener("US");
    await runSignalScan();
    await refreshStrategyRetrospective("US");
  },
  runUSLate: async (session) => {
    if (usHistoryDisabled) throw new Error("US history updates disabled");
    // --limit: the script's default cap (250) is for the hourly rotation, not this pass.
    await runEodPython([usHistoryPipeline, "--behind-session", session, "--limit", "100000",
      "--require-session-complete", "--min-bars", usHistoryMinBars, "--sleep", usHistorySleep]);
    await refreshEodFeatures("US");
    await runSignalScan();
  },
});
const stopMlSnapshotScheduler = startMlSnapshotScheduler({
  databaseUrl: process.env.DATABASE_URL,
  runIndia: (session) => new Promise((resolveRun, rejectRun) => {
    if (shuttingDown) { rejectRun(new Error("Service is shutting down")); return; }
    const child = spawn(process.execPath, [
      "--import", resolve(root, "scripts/ts-alias-hook.mjs"),
      mlSnapshotScript, "IN", session,
    ], { cwd: root, env: process.env, stdio: "inherit", timeout: 15 * 60_000 });
    mlSnapshotChild = child;
    child.once("error", rejectRun);
    child.once("close", (code, signal) => {
      if (mlSnapshotChild === child) mlSnapshotChild = null;
      if (code === 0 && !signal) resolveRun();
      else rejectRun(new Error(`ML snapshot job exited ${signal ?? code}`));
    });
  }),
  // Read-only: recompute the scheduled capture in Python and fail on any difference.
  verifyIndia: () => new Promise((resolveRun, rejectRun) => {
    if (!python || !existsSync(strongSwingParityPipeline)) { rejectRun(new Error("parity checker is unavailable")); return; }
    const child = spawn(python, [strongSwingParityPipeline, "--market", "IN", "--source", "scheduled"], {
      cwd: root, env: process.env, stdio: "inherit", timeout: 5 * 60_000,
    });
    child.once("error", rejectRun);
    child.once("close", (code, signal) => {
      if (code === 0 && !signal) resolveRun();
      else rejectRun(new Error(code === 3 ? "recorded values differ from the bars" : `checker exited ${signal ?? code}`));
    });
  }),
});
process.once("exit", stopEodScheduler);
process.once("exit", stopMlSnapshotScheduler);
scheduleDailyAmfiSync();
scheduleNseCatchup();
scheduleRecurringMarketRefresh();
scheduleMarketHoursQuoteRefresh();
scheduleNewsRefresh();
scheduleTrendContinuation();
scheduleSectorThrust();
scheduleTradeRecovery();
scheduleCorporateActionsSync();
scheduleMobileAlerts();
scheduleGmailDisclosureSync();
scheduleBackfillCron();
scheduleEmailDigest();
startEmbeddedBreezeWorker();
scheduleBreezeAccountSync();
scheduleBreezeAutoBuy();
scheduleCorporateResults(7, 0, "pre-open");
scheduleCorporateResults(17, 0, "post-close");
setTimeout(() => runCorporateResults("startup"), 90_000);
if (startupSyncDisabled) {
  console.log("[startup] immediate maintenance jobs disabled; recurring schedules remain active");
} else {
  setTimeout(() => {
    runAmfiSchemeMasterSync("startup");
    if (syncDisabled) {
      runMarketRefresh("startup");
      runFundamentals("startup");
    } else {
      runSync("startup");
    }
    // Print summary after startup syncs have time to complete (10 seconds)
    setTimeout(() => {
      if (syncStats.attempted > 0) {
        printSyncSummary();
      }
    }, 10000);
  }, 0);
}
