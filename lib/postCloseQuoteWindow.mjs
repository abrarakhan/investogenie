/**
 * Pure helpers for the daily 15:45-16:10 IST post-close India quote refresh and EOD recovery stages.
 *
 * Tracking the quote-sync stage and EOD trade-recovery stage separately ensures that if EOD
 * recovery fails, the next tick retries ONLY the fast EOD recovery job without re-running the
 * full priority quote sync. A bounded per-day retry cap prevents runaway loops on persistent errors.
 */

export const MAX_POST_CLOSE_EOD_ATTEMPTS = 3;
export const MAX_POST_CLOSE_QUOTE_SYNC_ATTEMPTS = 3;

/**
 * @param {Date} [now]
 * @param {string | null} [lastCompletedDate]
 * @param {(market: "IN" | "US", date: string) => boolean} [isTradingDayFn]
 * @returns {string | null}
 */
export function getIndiaPostCloseQuoteDate(
  now = new Date(),
  lastCompletedDate = null,
  isTradingDayFn = () => true,
) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const istDate = `${byType.year}-${byType.month}-${byType.day}`;
  if (!isTradingDayFn("IN", istDate) || lastCompletedDate === istDate) return null;
  const mins = Number(byType.hour) * 60 + Number(byType.minute);
  return mins >= 15 * 60 + 45 && mins <= 16 * 60 + 10 ? istDate : null;
}

/**
 * Determine which post-close stage(s) still need to run for the current IST window.
 *
 * @param {{
 *   now?: Date;
 *   isTradingDayFn?: (market: "IN" | "US", date: string) => boolean;
 *   lastQuoteSyncDate: string | null;
 *   lastRecoveryDate: string | null;
 *   recoveryAttemptsDate: string | null;
 *   recoveryAttempts: number;
 *   maxRecoveryAttempts?: number;
 *   quoteSyncAttemptsDate?: string | null;
 *   quoteSyncAttempts?: number;
 *   maxQuoteSyncAttempts?: number;
 * }} input
 * @returns {{ date: string; runQuoteSync: boolean; runRecovery: boolean } | null}
 */
export function planIndiaPostCloseStage({
  now = new Date(),
  isTradingDayFn = () => true,
  lastQuoteSyncDate,
  lastRecoveryDate,
  recoveryAttemptsDate,
  recoveryAttempts,
  quoteSyncAttemptsDate = null,
  quoteSyncAttempts = 0,
  maxRecoveryAttempts = MAX_POST_CLOSE_EOD_ATTEMPTS,
  maxQuoteSyncAttempts = MAX_POST_CLOSE_QUOTE_SYNC_ATTEMPTS,
}) {
  const date = getIndiaPostCloseQuoteDate(now, null, isTradingDayFn);
  if (!date) return null;
  const syncAttemptsToday = quoteSyncAttemptsDate === date ? quoteSyncAttempts : 0;
  const runQuoteSync = lastQuoteSyncDate !== date && syncAttemptsToday < maxQuoteSyncAttempts;
  const attemptsToday = recoveryAttemptsDate === date ? recoveryAttempts : 0;
  // Recovery needs a successful (or about-to-run) quote sync; a capped, never-successful sync stops the day.
  const quoteSyncUsable = lastQuoteSyncDate === date || runQuoteSync;
  const runRecovery = lastRecoveryDate !== date && attemptsToday < maxRecoveryAttempts && quoteSyncUsable;
  if (!runQuoteSync && !runRecovery) return null;
  return { date, runQuoteSync, runRecovery };
}
