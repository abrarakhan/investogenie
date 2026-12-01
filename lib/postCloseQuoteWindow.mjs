/**
 * Pure helper for the daily 15:45-16:10 IST post-close India quote refresh window.
 *
 * Returns the IST YYYY-MM-DD date string when a post-close refresh should run, or null otherwise.
 * Callers must only advance `lastCompletedDate` AFTER the sync actually ran and succeeded
 * so a skipped or failed attempt automatically retries on the next scheduler tick.
 *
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
