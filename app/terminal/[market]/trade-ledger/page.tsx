import { notFound, redirect } from "next/navigation";
import AppShell from "@/components/app/AppShell";
import SwingTradeLedger from "@/components/trade-ledger/SwingTradeLedger";
import LedgerAutoRefresh from "@/components/trade-ledger/LedgerAutoRefresh";
import MarketDataAutoRefresh from "@/components/app/MarketDataAutoRefresh";
import NewsRefreshButton from "@/components/screener/NewsRefreshButton";
import { getSessionUser } from "@/lib/auth";
import { getActiveNewsConfigs } from "@/lib/credentials.server";
import { normalizeMarket } from "@/lib/markets";
import { getSwingTradeLedger } from "@/lib/swingTradeLedger";
import { getPendingOrders } from "@/lib/swingPendingOrders";
import PendingOrders from "@/components/trade-ledger/PendingOrders";
import { markLiveMarketTargets } from "@/lib/liveMarketTargets";
import { getBreezeReconciliation } from "@/lib/breeze/broker";
import { getBreezeLedgerActivity } from "@/lib/breeze/ledgerActivity";
import BreezeLedgerActivity from "@/components/trade-ledger/BreezeLedgerActivity";
import BreezeReconciliationPanel from "@/components/trade-ledger/BreezeReconciliationPanel";

export const dynamic = "force-dynamic";

export default async function SwingTradeLedgerPage({ params, searchParams }: {
  params: Promise<{ market: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { market: marketParam } = await params;
  const market = normalizeMarket(marketParam);
  if (!market) notFound();
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const raw = await searchParams;
  const defaults = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
  const [trades, pendingOrders, newsConfig, breeze, brokerActivity] = await Promise.all([
    getSwingTradeLedger(user.id, market),
    getPendingOrders(user.id, market),
    getActiveNewsConfigs(),
    market === "IN" ? getBreezeReconciliation(user.id) : Promise.resolve(null),
    market === "IN" ? getBreezeLedgerActivity(user.id) : Promise.resolve([]),
  ]);
  if (market === "IN") {
    await markLiveMarketTargets(
      [
        ...trades.filter((trade) => trade.status === "OPEN").map((trade) => trade.assetId),
        ...pendingOrders.map((order) => order.assetId),
      ],
      "trade_ledger",
    );
  }
  return (
    <AppShell
      email={user.email}
      market={market}
      active="trade-ledger"
      title="Swing Trade Ledger"
      subtitle="Track real purchases against the exact target, stop, trail, and holding window recorded at entry."
      maxWidth="max-w-6xl"
      actions={<NewsRefreshButton market={market} configured={newsConfig.length > 0} />}
    >
      <LedgerAutoRefresh market={market} />
      <MarketDataAutoRefresh market={market} assetIds={trades.filter((trade) => trade.status === "OPEN").map((trade) => trade.assetId)} />
      {(breeze?.configured || brokerActivity.length > 0) && <BreezeLedgerActivity rows={brokerActivity} />}
      {breeze && <BreezeReconciliationPanel data={breeze} />}
      <PendingOrders market={market} orders={pendingOrders} />
      <SwingTradeLedger market={market} trades={trades} defaults={defaults} />
    </AppShell>
  );
}
