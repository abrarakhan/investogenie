import { describe, expect, it } from "vitest";
import { getIndiaPostCloseQuoteDate, planIndiaPostCloseStage } from "@/lib/postCloseQuoteWindow.mjs";

describe("getIndiaPostCloseQuoteDate", () => {
  const tradingDay = () => true;

  it("returns null before 15:45 IST and after 16:10 IST", () => {
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:14:00Z"), null, tradingDay)).toBeNull();
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:41:00Z"), null, tradingDay)).toBeNull();
  });

  it("fires inside 15:45-16:10 IST and stops once that date is marked completed", () => {
    const date = getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:15:00Z"), null, tradingDay);
    expect(date).toBe("2026-12-01");
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:19:00Z"), null, tradingDay)).toBe("2026-12-01");
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:21:00Z"), "2026-12-01", tradingDay)).toBeNull();
  });

  it("skips non-trading days", () => {
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:15:00Z"), null, () => false)).toBeNull();
  });
});

describe("planIndiaPostCloseStage", () => {
  const inside = new Date("2026-12-01T10:17:00Z"); // 15:47 IST
  const tradingDay = () => true;

  it("runs quote sync + recovery initially, then retries ONLY recovery if quote sync succeeded", () => {
    const initial = planIndiaPostCloseStage({
      now: inside,
      isTradingDayFn: tradingDay,
      lastQuoteSyncDate: null,
      lastRecoveryDate: null,
      recoveryAttemptsDate: null,
      recoveryAttempts: 0,
    });
    expect(initial).toEqual({ date: "2026-12-01", runQuoteSync: true, runRecovery: true });

    // Quote sync succeeded, EOD recovery failed once -> retry ONLY recovery, never repeat quote sync
    const retryRecovery = planIndiaPostCloseStage({
      now: inside,
      isTradingDayFn: tradingDay,
      lastQuoteSyncDate: "2026-12-01",
      lastRecoveryDate: null,
      recoveryAttemptsDate: "2026-12-01",
      recoveryAttempts: 1,
    });
    expect(retryRecovery).toEqual({ date: "2026-12-01", runQuoteSync: false, runRecovery: true });

    // Once recovery hits max attempts (3), stop retrying for the day
    const capped = planIndiaPostCloseStage({
      now: inside,
      isTradingDayFn: tradingDay,
      lastQuoteSyncDate: "2026-12-01",
      lastRecoveryDate: null,
      recoveryAttemptsDate: "2026-12-01",
      recoveryAttempts: 3,
    });
    expect(capped).toBeNull();

    // Once both succeeded, return null
    const done = planIndiaPostCloseStage({
      now: inside,
      isTradingDayFn: tradingDay,
      lastQuoteSyncDate: "2026-12-01",
      lastRecoveryDate: "2026-12-01",
      recoveryAttemptsDate: "2026-12-01",
      recoveryAttempts: 1,
    });
    expect(done).toBeNull();
  });

  it("caps failed quote-sync attempts per day and then stops the whole post-close stage", () => {
    const base = { now: inside, isTradingDayFn: tradingDay, lastQuoteSyncDate: null, lastRecoveryDate: null,
      recoveryAttemptsDate: null, recoveryAttempts: 0, quoteSyncAttemptsDate: "2026-12-01" };
    expect(planIndiaPostCloseStage({ ...base, quoteSyncAttempts: 2 })).toEqual({ date: "2026-12-01", runQuoteSync: true, runRecovery: true });
    expect(planIndiaPostCloseStage({ ...base, quoteSyncAttempts: 3 })).toBeNull();
    // A previous day's counter does not carry over.
    expect(planIndiaPostCloseStage({ ...base, quoteSyncAttemptsDate: "2026-11-30", quoteSyncAttempts: 3 }))
      .toEqual({ date: "2026-12-01", runQuoteSync: true, runRecovery: true });
  });
});
