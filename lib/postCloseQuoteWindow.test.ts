import { describe, expect, it } from "vitest";
import { getIndiaPostCloseQuoteDate } from "@/lib/postCloseQuoteWindow.mjs";

describe("getIndiaPostCloseQuoteDate", () => {
  const tradingDay = () => true;

  it("returns null before 15:45 IST and after 16:10 IST", () => {
    // 15:44 IST = 10:14 UTC
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:14:00Z"), null, tradingDay)).toBeNull();
    // 16:11 IST = 10:41 UTC
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:41:00Z"), null, tradingDay)).toBeNull();
  });

  it("fires inside 15:45-16:10 IST and stops once that date is marked completed", () => {
    // 15:45 IST = 10:15 UTC
    const date = getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:15:00Z"), null, tradingDay);
    expect(date).toBe("2026-12-01");
    // Retryable if previous attempt failed or was skipped (lastCompletedDate remains null)
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:19:00Z"), null, tradingDay)).toBe("2026-12-01");
    // Once completed, does not re-run on the same day
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:21:00Z"), "2026-12-01", tradingDay)).toBeNull();
  });

  it("skips non-trading days", () => {
    expect(getIndiaPostCloseQuoteDate(new Date("2026-12-01T10:15:00Z"), null, () => false)).toBeNull();
  });
});
