/**
 * Generalized overlap-guarded, timeout-safe child-process runner for scheduled Python jobs.
 *
 * - Prevents overlapping runs per `key` via `activeChildren` Map.
 * - Sends SIGTERM at `timeoutMs`, escalates to SIGKILL after `sigkillGraceMs` if still alive.
 * - Releases the slot strictly on actual `close` or `error` (never early on timeout).
 * - Tracks consecutive timeout kills per `key` and emits a loud error after `alertAfterKills`
 *   consecutive kills so a chronically stalled job stands out in logs.
 *
 * @param {{
 *   name: string;
 *   spawnFn: Function;
 *   command: string | null | undefined;
 *   cwd: string;
 *   env: Record<string, string | undefined>;
 *   activeChildren: Map<string, any>;
 *   isShuttingDown?: () => boolean;
 *   defaultTimeoutMs?: number;
 *   sigkillGraceMs?: number;
 *   alertAfterKills?: number;
 *   onLogError?: (message: string) => void;
 * }} options
 */
export function createWatchedChildRunner({
  name,
  spawnFn,
  command,
  cwd,
  env,
  activeChildren,
  isShuttingDown = () => false,
  defaultTimeoutMs = 90_000,
  sigkillGraceMs = 5_000,
  alertAfterKills = 3,
  onLogError = (msg) => console.error(msg),
}) {
  /** @type {Map<string, number>} */
  const consecutiveKills = new Map();

  /**
   * @param {{ key: string; args: string[]; label?: string; timeoutMs?: number }} runOptions
   * @returns {Promise<{ ran: boolean }>}
   */
  function run({ key, args, label = key, timeoutMs = defaultTimeoutMs }) {
    if (!command || isShuttingDown()) {
      return Promise.resolve({ ran: false });
    }
    if (activeChildren.has(key)) {
      console.log(`[${name}] skipping ${label}; prior run still active`);
      return Promise.resolve({ ran: false });
    }
    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs;

    return new Promise((resolveRun, rejectRun) => {
      let settled = false;
      let timedOut = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let killTimer = null;

      const child = spawnFn(command, args, {
        cwd,
        env,
        stdio: "inherit",
      });
      activeChildren.set(key, child);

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
        const streak = (consecutiveKills.get(key) ?? 0) + 1;
        consecutiveKills.set(key, streak);
        try { child.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
        }, sigkillGraceMs);
        if (streak >= alertAfterKills) {
          onLogError(
            `[CRITICAL][${name}] ${label} killed ${streak} times in a row (timeout ${effectiveTimeoutMs / 1000}s) — investigate stalled job`,
          );
        }
        settle(new Error(`${name} ${label} timed out after ${effectiveTimeoutMs / 1000}s`));
      }, effectiveTimeoutMs);

      child.once("error", (/** @type {Error} */ error) => {
        if (killTimer) clearTimeout(killTimer);
        activeChildren.delete(key);
        settle(error);
      });

      child.once("close", (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
        if (killTimer) clearTimeout(killTimer);
        activeChildren.delete(key);
        if (timedOut) return;
        if (code === 0 && !signal) {
          consecutiveKills.set(key, 0);
          settle(null, { ran: true });
        } else if (isShuttingDown()) {
          settle(null, { ran: false });
        } else {
          settle(new Error(`${name} ${label} exited ${signal ?? code}`));
        }
      });
    });
  }

  /** @param {string} signal */
  function stopAll(signal = "SIGTERM") {
    for (const child of activeChildren.values()) {
      try { child.kill(signal); } catch {}
    }
  }

  return { run, stopAll, getConsecutiveKills: (/** @type {string} */ key) => consecutiveKills.get(key) ?? 0 };
}
