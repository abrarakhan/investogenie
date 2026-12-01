/**
 * Pure planner for a once-per-IST-day job that may run only inside a time window.
 *
 * Returns the IST YYYY-MM-DD date when the job should start now, or null. The caller records
 * `lastCompletedDate` only after a successful run and counts every started attempt in
 * `attempts` / `attemptsDate`, so a failing job retries on later ticks but stops after `maxAttempts`.
 *
 * @param {{
 *   now?: Date;
 *   lastCompletedDate?: string | null;
 *   attemptsDate?: string | null;
 *   attempts?: number;
 *   startMinute: number;
 *   endMinute: number;
 *   maxAttempts?: number;
 * }} options
 * @returns {string | null}
 */
export function planDailyJob({
  now = new Date(),
  lastCompletedDate = null,
  attemptsDate = null,
  attempts = 0,
  startMinute,
  endMinute,
  maxAttempts = 3,
}) {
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
  const date = `${byType.year}-${byType.month}-${byType.day}`;
  if (lastCompletedDate === date) return null;
  const minutes = (Number(byType.hour) % 24) * 60 + Number(byType.minute);
  if (minutes < startMinute || minutes > endMinute) return null;
  const attemptsToday = attemptsDate === date ? attempts : 0;
  return attemptsToday < maxAttempts ? date : null;
}
