/**
 * Overlap-guarded, timeout-safe runner for `pipelines/trade_recovery_monitor.py`.
 *
 * - Prevents concurrent runs for the same market via `activeChildren` Map.
 * - Sends SIGTERM at `timeoutMs`, escalates to SIGKILL after `sigkillGraceMs` if still alive.
 * - Releases the per-market slot strictly on actual `close` or `error` (never early on timeout).
 *
 * @param {{
 *   spawnFn: Function;
 *   python: string | null | undefined;
 *   scriptPath: string;
 *   scriptExists?: () => boolean;
 *   cwd: string;
 *   env: Record<string, string | undefined>;
 *   activeChildren: Map<string, any>;
 *   isShuttingDown?: () => boolean;
 *   timeoutMs?: number;
 *   modeTimeoutMs?: Partial<Record<"LIVE" | "EOD", number>>;
 *   sigkillGraceMs?: number;
 * }} options
 */
export function createTradeRecoveryRunner({
  spawnFn,
  python,
  scriptPath,
  scriptExists = () => true,
  cwd,
  env,
  activeChildren,
  isShuttingDown = () => false,
  timeoutMs = 180_000,
  modeTimeoutMs = {},
  sigkillGraceMs = 5_000,
}) {
  /**
   * @param {"IN" | "US"} market
   * @param {"LIVE" | "EOD"} mode
   * @param {string} trigger
   * @returns {Promise<{ ran: boolean }>}
   */
  return function runTradeRecovery(market, mode, trigger) {
    if (!python || !scriptExists() || isShuttingDown()) {
      return Promise.resolve({ ran: false });
    }
    if (activeChildren.has(market)) {
      console.log(`[trade-recovery] skipping ${market} ${mode} (${trigger}); prior run still active`);
      return Promise.resolve({ ran: false });
    }
    // EOD runs once after close and may re-score every open trade, so it can have a longer budget than LIVE.
    const effectiveTimeoutMs = modeTimeoutMs[mode] ?? timeoutMs;
    return new Promise((resolveRun, rejectRun) => {
      let settled = false;
      let timedOut = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let killTimer = null;
      const child = spawnFn(python, [scriptPath, "--market", market, "--mode", mode], {
        cwd,
        env,
        stdio: "inherit",
      });
      activeChildren.set(market, child);

      /** @param {Error | null} err @param {{ ran: boolean }} [result] */
      const settle = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        if (err) rejectRun(err);
        else resolveRun(result ?? { ran: false });
      };

      const watchdog = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
        }, sigkillGraceMs);
        settle(new Error(`trade recovery ${market} ${mode} (${trigger}) timed out after ${effectiveTimeoutMs / 1000}s`));
      }, effectiveTimeoutMs);

      child.once("error", (/** @type {Error} */ error) => {
        if (killTimer) clearTimeout(killTimer);
        activeChildren.delete(market);
        settle(error);
      });

      child.once("close", (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
        if (killTimer) clearTimeout(killTimer);
        activeChildren.delete(market);
        if (timedOut) return;
        if (code === 0 && !signal) settle(null, { ran: true });
        else if (isShuttingDown()) settle(null, { ran: false });
        else settle(new Error(`trade recovery ${market} ${mode} (${trigger}) exited ${signal ?? code}`));
      });
    });
  };
}
