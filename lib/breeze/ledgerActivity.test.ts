import { describe, expect, it, vi } from "vitest";
import { tenantQuery } from "@/lib/db";
import { getBreezeLedgerActivity, toBreezeLedgerExecution } from "./ledgerActivity";

vi.mock("@/lib/db", () => ({ tenantQuery: vi.fn() }));

const buy = { id: "buy", ticker: "ITC", side: "Buy", trade_date: "05-Feb-2025", quantity: "3", price: "452.55" };

describe("Breeze ledger activity", () => {
  it("uses the execution date and broker price for buys and sells", async () => {
    vi.mocked(tenantQuery).mockResolvedValue([
      buy,
      { ...buy, id: "sell", side: "Sell", trade_date: "06-Feb-2025", quantity: "1", price: "460" },
    ]);
    const rows = await getBreezeLedgerActivity("owner");
    expect(tenantQuery).toHaveBeenCalledWith("owner", expect.stringContaining("s.user_id=$1 and s.snapshot_type='TRADE'"), ["owner"]);
    expect(rows).toEqual([
      { id: "sell", ticker: "ITC", side: "SELL", executedOn: "2025-02-06", quantity: 1, price: 460 },
      { id: "buy", ticker: "ITC", side: "BUY", executedOn: "2025-02-05", quantity: 3, price: 452.55 },
    ]);
  });

  it("skips impossible dates and unusable executions", () => {
    expect(toBreezeLedgerExecution({ ...buy, trade_date: "31-Feb-2025" })).toBeNull();
    expect(toBreezeLedgerExecution({ ...buy, quantity: "0" })).toBeNull();
    expect(toBreezeLedgerExecution({ ...buy, side: "Pending" })).toBeNull();
  });
});
