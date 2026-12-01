import { describe, expect, it } from "vitest";
import { planDailyJob } from "@/lib/dailyJobWindow.mjs";

// 22:30-23:45 IST
const window = { startMinute: 22 * 60 + 30, endMinute: 23 * 60 + 45 };

describe("planDailyJob", () => {
  it("runs only inside the IST window", () => {
    expect(planDailyJob({ ...window, now: new Date("2026-12-01T16:59:00Z") })).toBeNull(); // 22:29 IST
    expect(planDailyJob({ ...window, now: new Date("2026-12-01T17:00:00Z") })).toBe("2026-12-01"); // 22:30 IST
    expect(planDailyJob({ ...window, now: new Date("2026-12-01T18:15:00Z") })).toBe("2026-12-01"); // 23:45 IST
    expect(planDailyJob({ ...window, now: new Date("2026-12-01T18:16:00Z") })).toBeNull(); // 23:46 IST
  });

  it("uses the IST calendar date, not UTC", () => {
    // 23:00 IST on 12-01 is 17:30 UTC the same day; 00:10 IST on 12-02 is outside the window.
    expect(planDailyJob({ ...window, now: new Date("2026-12-01T17:30:00Z") })).toBe("2026-12-01");
    expect(planDailyJob({ ...window, now: new Date("2026-12-01T18:40:00Z") })).toBeNull();
  });

  it("stops once the date is completed and caps attempts per day", () => {
    const now = new Date("2026-12-01T17:30:00Z");
    expect(planDailyJob({ ...window, now, lastCompletedDate: "2026-12-01" })).toBeNull();
    expect(planDailyJob({ ...window, now, attemptsDate: "2026-12-01", attempts: 2 })).toBe("2026-12-01");
    expect(planDailyJob({ ...window, now, attemptsDate: "2026-12-01", attempts: 3 })).toBeNull();
    // Yesterday's attempts do not carry over.
    expect(planDailyJob({ ...window, now, attemptsDate: "2026-11-30", attempts: 3 })).toBe("2026-12-01");
  });
});
