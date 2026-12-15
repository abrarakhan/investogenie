import { beforeEach, describe, expect, it, vi } from "vitest";
import { tenantQuery } from "@/lib/db";
import { getTodayReadySignalHistory, isReadyHistoryEngine } from "@/lib/candidateSignalHistory";

vi.mock("@/lib/db", () => ({ tenantQuery: vi.fn() }));

describe("Strong Swing readiness history", () => {
  beforeEach(() => vi.clearAllMocks());

  it("queries only strategies with sections on Strong Swing", async () => {
    vi.mocked(tenantQuery).mockResolvedValue([]);

    await getTodayReadySignalHistory("user", "IN");

    expect(tenantQuery).toHaveBeenCalledWith(
      "user",
      expect.stringContaining("o.engine=any($3::text[])"),
      ["user", "IN", ["STRONG_SWING", "MOMENTUM_IGNITION", "MOMENTUM_IGNITION_V2", "TREND_CONTINUATION"]],
    );
  });

  it("rejects Tactical Radar and inherited object keys", () => {
    expect(isReadyHistoryEngine("TACTICAL_RADAR")).toBe(false);
    expect(isReadyHistoryEngine("constructor")).toBe(false);
    expect(isReadyHistoryEngine("STRONG_SWING")).toBe(true);
  });
});
