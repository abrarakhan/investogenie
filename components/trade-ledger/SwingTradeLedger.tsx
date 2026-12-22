import { addSwingTrade, confirmSwingTradeGtt, recordSwingTradeSale, updateSwingTrade, updateSwingTradeSale } from "@/app/terminal/[market]/trade-ledger/actions";
import AssetPicker from "@/components/dashboard/AssetPicker";
import DeleteTradeButton from "@/components/trade-ledger/DeleteTradeButton";
import OrderCostPreview from "@/components/trade-ledger/OrderCostPreview";
import PendingSubmit from "@/components/trade-ledger/PendingSubmit";
import { type SwingLedgerTrade, type SwingTradeLedgerSummary, type SwingTradeState } from "@/lib/swingTradeLedger";
import { buildTradeRiskWatch } from "@/lib/tradeRiskWatch";
import { summarizeLedgerBooks } from "@/lib/swingTradeLedgerPython";

const STATE: Record<SwingTradeState, { label: string; style: string }> = {
  ON_TRACK: { label: "On track", style: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  TARGET_REACHED: { label: "Target reached", style: "border-cyan-400/30 bg-cyan-400/10 text-cyan-200" },
  STOP_BREACHED: { label: "Stop breached", style: "border-rose-500/35 bg-rose-500/12 text-rose-300" },
  TRAIL_BREACHED: { label: "Trail breached", style: "border-rose-500/35 bg-rose-500/12 text-rose-300" },
  WINDOW_EXPIRED: { label: "Window expired", style: "border-amber-500/35 bg-amber-500/10 text-amber-300" },
  NO_QUOTE: { label: "Quote unavailable", style: "border-white/15 bg-white/5 text-white/50" },
  CLOSED: { label: "Closed", style: "border-white/15 bg-white/5 text-white/50" },
};
const RISK = {
  NORMAL: { label: "Risk normal", style: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  CAUTION: { label: "Market caution", style: "border-amber-500/35 bg-amber-500/10 text-amber-200" },
  RISK_OFF: { label: "Exit risk", style: "border-rose-500/40 bg-rose-500/12 text-rose-200" },
} as const;

const money = (value: number | null, currency: string) => value === null ? "—" : new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 2 }).format(value);
const pct = (value: number | null) => value === null ? "—" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
const price = (value: number | null) => value === null ? "—" : value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quoteTime = (value: string | null, market: "IN" | "US") => value === null ? "unavailable" : new Intl.DateTimeFormat("en-IN", {
  day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
  timeZone: market === "IN" ? "Asia/Kolkata" : "America/New_York",
}).format(new Date(value));

export default async function SwingTradeLedger({ market, trades, defaults }: {
  market: "IN" | "US";
  trades: SwingLedgerTrade[];
  defaults: Record<string, string | undefined>;
}) {
  const open = trades.filter((trade) => trade.status === "OPEN");
  const closed = trades.filter((trade) => trade.status === "CLOSED");
  // The whole book plus each trade on its own, in a single Python call. Summarising inside
  // TradeCard would spawn one process per card, so the per-trade figures are computed here
  // and handed down.
  const [summary, ...perTrade] = await summarizeLedgerBooks([trades, ...trades.map((trade) => [trade])]);
  const returnsByTrade = new Map<string, SwingTradeLedgerSummary>(
    trades.map((trade, index) => [trade.id, perTrade[index]]),
  );
  const currency = market === "IN" ? "INR" : "USD";
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="space-y-6">
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Summary label="Open trades" value={String(summary.openCount)} />
        <Summary label="Open capital" value={money(summary.openInvestedValue, currency)} />
        <Summary label="Overall P&L" value={money(summary.overallPnlValue, currency)} tone={summary.overallPnlValue >= 0 ? "good" : "bad"} />
        <Summary label="ROI" value={pct(summary.roiPct)} tone={(summary.roiPct ?? 0) >= 0 ? "good" : "bad"} />
      </section>
      <details className="rounded-lg border border-white/10 bg-white/[0.02]">
        <summary className="cursor-pointer list-none px-4 py-3 text-sm font-semibold text-white/55 [&::-webkit-details-marker]:hidden">Performance details · {summary.closedCount} closed trades</summary>
        <div className="grid grid-cols-2 gap-3 border-t border-white/10 p-3 sm:p-4 md:grid-cols-5">
          <Summary label="Capital added" value={money(summary.capitalEmployedValue, currency)} />
          <Summary label="Trade turnover" value={money(summary.totalInvestedValue, currency)} />
          <Summary label="Unrealized P&L" value={money(summary.unrealizedPnlValue, currency)} tone={summary.unrealizedPnlValue >= 0 ? "good" : "bad"} />
          <Summary label="Realized P&L" value={money(summary.realizedPnlValue, currency)} tone={summary.realizedPnlValue >= 0 ? "good" : "bad"} />
          <Summary label="XIRR · annualized" value={pct(summary.xirrPct)} tone={(summary.xirrPct ?? 0) >= 0 ? "good" : "bad"} className="col-span-2 md:col-span-1" />
        </div>
        <p className="px-4 pb-4 text-[11px] leading-relaxed text-white/35">Capital added is the cash required to fund purchases before later sale proceeds are recycled. ROI is total P&amp;L divided by that cash. Turnover is cumulative purchases. XIRR is annualized and can be extreme for short periods.</p>
      </details>

      <details open={Boolean(defaults.ticker)} className="rounded-lg border border-white/10 bg-white/[0.02]">
        <summary className="cursor-pointer list-none px-5 py-4 font-semibold [&::-webkit-details-marker]:hidden">
          {(defaults.strategy === "STRONG_SWING" || defaults.strategy === "MOMENTUM_IGNITION" || defaults.strategy === "ARMED_SWING") && defaults.ticker
            ? `Buy & track ${defaults.ticker}`
            : "Log a purchased swing trade"}
          <span className="ml-2 text-sm font-normal text-white/40">Freeze the plan you bought against</span>
        </summary>
        <form action={addSwingTrade} className="grid gap-4 border-t border-white/10 p-5 sm:grid-cols-2 lg:grid-cols-4">
          <input type="hidden" name="market" value={market} />
          <input type="hidden" name="entryStatus" value="OPEN" />
          <Field label="Stock name or ticker">
            <AssetPicker
              name="assetId"
              queryName="ticker"
              country={market}
              defaultAssetId={defaults.assetId}
              defaultTicker={defaults.ticker}
              placeholder="e.g. RELIANCE or Reliance Industries"
              required
            />
          </Field>
          <Field label="Purchase date"><input name="boughtOn" type="date" required max={today} defaultValue={defaults.boughtOn ?? today} className="field" /></Field>
          <Field label="Actual buy price (₹ per share)"><input name="buyPrice" type="number" inputMode="decimal" min="0.000001" step="any" required defaultValue={defaults.buyPrice ?? defaults.current ?? ""} className="field" /></Field>
          <Field label={market === "IN" ? "Quantity (whole shares)" : "Quantity"}><input name="quantity" type="number" inputMode={market === "IN" ? "numeric" : "decimal"} min={market === "IN" ? "1" : "0.000001"} step={market === "IN" ? "1" : "any"} required className="field" /></Field>
          <input type="hidden" name="strategyKey" value={defaults.strategy ?? ""} />
          {/* Candidate purchases are validated against this server-held plan; its levels are read from the database. */}
          <input type="hidden" name="planId" value={defaults.planId ?? ""} />
          <input type="hidden" name="projectionEntry" value={defaults.entry ?? ""} />
          <input type="hidden" name="projectedTarget" value={defaults.target ?? ""} />
          <input type="hidden" name="projectedStop" value={defaults.stop ?? ""} />
          <input type="hidden" name="expectedHoldingDays" value={defaults.days ?? ""} />
          <input type="hidden" name="projectedTrailingStop" value={defaults.trail ?? ""} />
          {market === "IN" && <OrderCostPreview />}
          <p className="text-xs leading-5 text-white/40 sm:col-span-2 lg:col-span-3">
            Strategy, target, stop, trailing stop, and projected holding period are captured automatically from the latest swing candidate data.
          </p>
          <PendingSubmit closeOnDone={false} pendingLabel="Recording…" className="h-11 self-end rounded-lg bg-[var(--ig-accent)] px-5 text-sm font-bold text-black transition-opacity hover:opacity-90">
            {defaults.strategy === "STRONG_SWING" || defaults.strategy === "MOMENTUM_IGNITION" || defaults.strategy === "ARMED_SWING" ? "Confirm purchase & track" : "Add to ledger"}
          </PendingSubmit>
        </form>
      </details>

      <details className="rounded-lg border border-white/10 bg-white/[0.02]">
        <summary className="cursor-pointer list-none px-5 py-4 font-semibold [&::-webkit-details-marker]:hidden">
          Log a past trade
          <span className="ml-2 text-sm font-normal text-white/40">Record a trade that has already been sold</span>
        </summary>
        <form action={addSwingTrade} className="grid gap-4 border-t border-white/10 p-5 sm:grid-cols-2 lg:grid-cols-4">
          <input type="hidden" name="market" value={market} />
          <input type="hidden" name="entryStatus" value="CLOSED" />
          <Field label="Stock name or ticker">
            <AssetPicker name="assetId" queryName="ticker" country={market} placeholder="e.g. RELIANCE" required />
          </Field>
          <Field label="Purchase date"><input name="boughtOn" type="date" required max={today} className="field" /></Field>
          <Field label="Actual buy price"><input name="buyPrice" type="number" inputMode="decimal" min="0.000001" step="any" required className="field" /></Field>
          <Field label={market === "IN" ? "Quantity (whole shares)" : "Quantity"}><input name="quantity" type="number" inputMode={market === "IN" ? "numeric" : "decimal"} min={market === "IN" ? "1" : "0.000001"} step={market === "IN" ? "1" : "any"} required className="field" /></Field>
          <Field label="Exit date"><input name="closedOn" type="date" required max={today} className="field" /></Field>
          <Field label="Exit price"><input name="exitPrice" type="number" min="0.000001" step="any" required className="field" /></Field>
          <Field label="Exit reason"><select name="closeReason" className="field bg-[#090c12]"><option>Target reached</option><option>Trailing stop</option><option>Stop loss</option><option>Holding window expired</option><option>Manual exit</option></select></Field>
          <PendingSubmit closeOnDone={false} pendingLabel="Adding…" className="h-11 self-end rounded-lg bg-[var(--ig-accent)] px-5 text-sm font-bold text-black transition-opacity hover:opacity-90">Add past trade</PendingSubmit>
          <p className="text-xs leading-5 text-white/40 sm:col-span-2 lg:col-span-4">
            The ledger uses the stock&apos;s existing swing analysis to fill the frozen strategy projection and records your actual realized result.
          </p>
        </form>
      </details>

      <section>
        <div className="mb-3"><h2 className="text-xl font-bold">Open trades</h2><p className="mt-1 text-sm text-white/42">Targets are projections, not guarantees. Exit alerts follow the frozen strategy plan.</p></div>
        {open.length === 0
          ? <div className="rounded-lg border border-white/10 px-5 py-12 text-center text-white/40">No open trades logged yet.</div>
          : <div className="grid gap-4">{open.map((trade) => <TradeCard key={trade.id} trade={trade} today={today} returns={returnsByTrade.get(trade.id)!} />)}</div>}
      </section>

      {closed.length > 0 && <section><div className="mb-3 flex flex-wrap items-baseline justify-between gap-2"><h2 className="text-xl font-bold">Closed trades</h2><span className={`text-sm font-semibold tabular-nums ${summary.realizedPnlValue >= 0 ? "text-emerald-300" : "text-rose-300"}`}>Realized P&amp;L {money(summary.realizedPnlValue, currency)}</span></div><div className="grid gap-3">{closed.map((trade) => <TradeCard key={trade.id} trade={trade} today={today} returns={returnsByTrade.get(trade.id)!} />)}</div></section>}
    </div>
  );
}

function Summary({ label, value, tone, className = "" }: { label: string; value: string; tone?: "good" | "bad"; className?: string }) {
  // Large lakh-formatted amounts must fit a half-width phone card, and a negative sign must never wrap off its number.
  return <div className={`min-w-0 rounded-lg border border-white/10 bg-white/[0.025] p-3 sm:p-4 ${className}`}><div className="truncate text-[11px] uppercase tracking-[0.1em] text-white/35 sm:text-xs sm:tracking-[0.16em]">{label}</div><div className={`mt-2 whitespace-nowrap text-lg font-bold tabular-nums tracking-tight sm:text-2xl ${tone === "good" ? "text-emerald-300" : tone === "bad" ? "text-rose-300" : ""}`}>{value}</div></div>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="text-xs text-white/50">{label}{children}</label>;
}

function TradeCard({ trade, today, returns }: { trade: SwingLedgerTrade; today: string; returns: SwingTradeLedgerSummary }) {
  const state = STATE[trade.progress.state];
  const exitNow = trade.status === "OPEN" && trade.revisedPlan.action === "EXIT";
  const progressWidth = Math.max(0, Math.min(100, trade.progress.targetProgressPct ?? 0));
  const tradeReturns = returns;
  // Open trades value the shares still held; closed trades show what the sales returned.
  const closed = trade.status === "CLOSED";
  const investedValue = trade.progress.investedValue;
  const currentValue = closed ? investedValue + trade.realizedPnlValue : trade.progress.currentValue;
  return (
    <article className="rounded-lg border border-white/10 bg-white/[0.025] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><div className="flex items-center gap-2"><h3 className="text-xl font-black">{trade.ticker}</h3><span className="text-xs text-white/35">{trade.exchange}</span></div><div className="mt-1 text-sm text-white/45">{trade.strategyLabel} · bought {trade.boughtOn}</div></div>
        <div className="flex flex-wrap justify-end gap-2">
          <span className={`rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide ${exitNow ? RISK.RISK_OFF.style : state.style}`}>{exitNow ? "Exit now" : state.label}</span>
          {trade.status === "OPEN" && !exitNow && trade.risk.state !== "NORMAL" && <span className={`rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide ${RISK[trade.risk.state].style}`}>{RISK[trade.risk.state].label}</span>}
          {trade.status === "OPEN" && (trade.progress.recordedStopReclaim || trade.recovery?.status === "REBOUND_DETECTED" || trade.recovery?.status === "STOP_RECLAIMED") && (
            <span className="rounded-full border border-sky-400/40 bg-sky-500/15 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-sky-200">
              {trade.progress.recordedStopReclaim || trade.recovery?.status === "STOP_RECLAIMED" ? "Stop reclaimed" : "Rebound detected"}
            </span>
          )}
          {trade.status === "OPEN" && !trade.progress.recordedStopReclaim && trade.recovery?.status === "UNVERIFIED" && (
            <span className="rounded-full border border-white/20 bg-white/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-white/65">
              Recovery unverified
            </span>
          )}
        </div>
      </div>
      {trade.status === "OPEN" && trade.recovery && trade.recovery.status !== "NONE" && trade.recovery.headline && (
        <div className={`mt-3 rounded-lg border px-3.5 py-2.5 text-xs ${
          trade.recovery.status === "UNVERIFIED"
            ? "border-white/15 bg-white/[0.04] text-white/65"
            : "border-sky-400/35 bg-sky-500/10 text-sky-100"
        }`}>
          <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
            <span>{trade.progress.recordedStopReclaim ? "Latest recovery scan context" : trade.recovery.headline}</span>
            {trade.recovery.sectorThrustGroup && (
              <span className="rounded-full border border-sky-300/30 bg-sky-400/15 px-2 py-0.5 text-[10px] font-bold text-sky-200">
                Sector Thrust: {trade.recovery.sectorThrustGroup}
              </span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap gap-3 font-mono text-[11px] opacity-80">
            {trade.recovery.move2dPct !== null && <span>2D {pct(trade.recovery.move2dPct)}</span>}
            {trade.recovery.volumePace !== null && <span>20D Vol {trade.recovery.volumePace.toFixed(1)}x</span>}
            {trade.recovery.relativeStrength20d !== null && <span>20D RS {pct(trade.recovery.relativeStrength20d)}</span>}
          </div>
          {trade.recovery.freshSetup.status === "QUALIFIED" && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-sky-400/20 pt-2 text-[11px]">
              <span className="font-semibold text-emerald-200">
                Fresh setup qualified: {trade.recovery.freshSetup.label}
                {trade.recovery.freshSetup.entry !== null && ` · Entry ${price(trade.recovery.freshSetup.entry)}`}
                {trade.recovery.freshSetup.stop !== null && ` · Invalidation ${price(trade.recovery.freshSetup.stop)}`}
                {trade.recovery.freshSetup.target !== null && ` · Target ${price(trade.recovery.freshSetup.target)}`}
              </span>
              {trade.recovery.freshSetup.route && (
                <a href={trade.recovery.freshSetup.route} className="font-semibold text-sky-200 underline underline-offset-2 hover:text-white">
                  View setup
                </a>
              )}
            </div>
          )}
          {trade.recovery.freshSetup.status === "RECENT_SIGNAL" && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-sky-400/20 pt-2 text-[11px] text-amber-200/90">
              <span>
                {trade.recovery.freshSetup.label}
                {trade.recovery.freshSetup.blocker ? ` (${trade.recovery.freshSetup.blocker})` : ""}
              </span>
              {trade.recovery.freshSetup.route && (
                <a href={trade.recovery.freshSetup.route} className="font-semibold text-sky-200 underline underline-offset-2 hover:text-white">
                  Inspect scan
                </a>
              )}
            </div>
          )}
          {trade.recovery.freshSetup.status === "BLOCKED" && trade.recovery.freshSetup.blocker && (
            <div className="mt-2 border-t border-sky-400/20 pt-2 text-[11px] text-sky-100/75">
              Fresh setup recheck: Not qualified — {trade.recovery.freshSetup.blocker}
            </div>
          )}
        </div>
      )}
      {trade.status === "OPEN" && <RiskWatchBanner trade={trade} />}
      {trade.status === "OPEN" && <RevisedPlanPanel trade={trade} />}
      {trade.status === "OPEN" && <TradeRiskPanel trade={trade} />}
      {trade.status === "OPEN" && <GttProtectionPanel trade={trade} />}
      <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Metric label="Buy" value={price(trade.buyPrice)} />
        <Metric label={trade.status === "CLOSED" ? "Exit" : "Current"} value={price(trade.status === "CLOSED" ? trade.exitPrice : trade.currentPrice)} tone={(trade.progress.pnlPct ?? 0) >= 0 ? "good" : "bad"} />
        <Metric label="Invested" value={money(investedValue, trade.currency)} />
        <Metric label={closed ? "Exit value" : "Current value"} value={money(currentValue, trade.currency)} tone={(currentValue ?? investedValue) >= investedValue ? "good" : "bad"} />
        <Metric label="P&L" value={pct(trade.progress.pnlPct)} tone={(trade.progress.pnlPct ?? 0) >= 0 ? "good" : "bad"} />
        <Metric label="Held / projected" value={`${trade.progress.daysHeld} / ${trade.expectedHoldingDays} days`} />
      </div>
      <div className="mt-5"><div className="flex justify-between text-xs"><span className="text-white/45">Progress from buy to projected target</span><span className="font-mono text-white/70">{trade.progress.targetProgressPct === null ? "—" : `${trade.progress.targetProgressPct.toFixed(0)}%`}</span></div><div className="mt-2 h-2 overflow-hidden rounded-full bg-white/8"><div className="h-full rounded-full bg-[var(--ig-accent)]" style={{ width: `${progressWidth}%` }} /></div></div>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Metric label="Target" value={price(trade.projectedTarget)} tone="good" />
        <Metric label="Upside to target" value={pct(trade.progress.remainingUpsidePct)} tone={(trade.progress.remainingUpsidePct ?? 0) >= 0 ? "good" : "muted"} />
        <Metric label="Effective trail" value={price(trade.effectiveTrailingStop)} tone={trade.progress.state === "TRAIL_BREACHED" ? "bad" : "warn"} />
        <Metric label="Days remaining" value={String(trade.progress.daysRemaining)} tone={trade.progress.daysRemaining ? "muted" : "warn"} />
      </div>
      {trade.progress.recordedStopReclaim && (
        <div className="mt-4 rounded-lg border border-sky-400/30 bg-sky-500/10 p-3 text-sm text-sky-100">
          <strong>Recorded stop reclaimed</strong>
          <p className="mt-1">
            {price(trade.currentPrice)} is back {trade.progress.recordedStopReclaim.short ? "below" : "above"} the recorded stop of {price(trade.progress.recordedStopReclaim.stop)}.
            {" "}The position has improved by {price(trade.progress.recordedStopReclaim.improvementPerShare)} per share since the first recorded breach.
            {" "}See the current risk badge for the original plan.
          </p>
        </div>
      )}
      <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1 border-t border-white/8 pt-3 text-xs text-white/38">
        <span>Initial stop {price(trade.projectedStop)}</span>
        {trade.firstStopBreachedAt && (
          <span className="text-rose-300/80">
            First stop breach {price(trade.firstStopBreachPrice)}
            {trade.firstStopBreachStopLevel !== null ? ` vs stop ${price(trade.firstStopBreachStopLevel)}` : ""}
            {" "}({trade.firstStopBreachSource ?? "verified"} · {new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(trade.firstStopBreachedAt))} IST)
          </span>
        )}
        <span>Purchased {trade.quantity.toLocaleString("en-IN")}</span>
        {trade.soldQuantity > 0 && <span>Sold {trade.soldQuantity.toLocaleString("en-IN")}</span>}
        <span>Remaining {trade.remainingQuantity.toLocaleString("en-IN")}</span>
        {trade.soldQuantity > 0 && <span className={trade.realizedPnlValue >= 0 ? "text-emerald-300" : "text-rose-300"}>Realized {money(trade.realizedPnlValue, trade.currency)}</span>}
        {trade.strategyExitLine !== null && <span className={trade.strategyCloseExitConfirmed ? "text-rose-300" : "text-white/45"}>
          {trade.strategyCloseExitConfirmed ? "Completed close crossed" : "Close-confirmed exit"} {trade.strategyExitLabel} {price(trade.strategyExitLine)}
        </span>}
        {trade.scaleOutTarget !== null && <span className="text-amber-200">
          First scale-out {trade.scaleOutRemainingQuantity.toLocaleString("en-IN", { maximumFractionDigits: 4 })} shares at {price(trade.scaleOutTarget)}
        </span>}
        <span className={(tradeReturns.roiPct ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}>ROI {pct(tradeReturns.roiPct)}</span>
        <span className={(tradeReturns.xirrPct ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}>XIRR {pct(tradeReturns.xirrPct)}</span>
        <span>Quote session {trade.quoteAsOf ?? "unavailable"}</span>
        <span>Updated {quoteTime(trade.quoteUpdatedAt, trade.market)} {trade.market === "IN" ? "IST" : "ET"}</span>
        {trade.notes && <span>{trade.notes}</span>}
      </div>
      {trade.status === "OPEN" && <details className="mt-4"><summary className="cursor-pointer text-sm font-semibold text-white/55 hover:text-white">Record partial or full sale</summary><form action={recordSwingTradeSale} className="mt-3 grid gap-3 rounded-lg border border-white/10 bg-black/25 p-3 sm:grid-cols-2 lg:grid-cols-5"><input type="hidden" name="tradeId" value={trade.id} /><input type="hidden" name="market" value={trade.market} /><Field label="Sale date"><input name="soldOn" type="date" required min={trade.boughtOn} max={today} defaultValue={today} className="field" /></Field><Field label={`Quantity (max ${trade.remainingQuantity.toLocaleString("en-IN")})`}><input name="soldQuantity" type="number" min="0.000001" max={trade.remainingQuantity} step="any" required defaultValue={trade.remainingQuantity} className="field" /></Field><Field label="Sale price"><input name="exitPrice" type="number" min="0.000001" step="any" required defaultValue={trade.currentPrice ?? ""} className="field" /></Field><Field label="Reason"><select name="saleReason" className="field bg-[#090c12]"><option>Partial profit booking</option><option>Target reached</option><option>Trailing stop</option><option>Stop loss</option><option>Holding window expired</option><option>Manual exit</option></select></Field><PendingSubmit pendingLabel="Recording…" className="h-11 self-end rounded-lg border border-white/15 bg-white/8 text-sm font-semibold hover:bg-white/12">Record sale</PendingSubmit></form></details>}
      {trade.exits.length > 0 && <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-white/45 hover:text-white">Sale history · {trade.exits.length}</summary><div className="mt-2 divide-y divide-white/8 rounded-lg border border-white/8 bg-black/20 px-3">{trade.exits.map((exit) => <div key={exit.id} className="py-3 text-xs"><div className="grid gap-1 sm:grid-cols-5 sm:items-center"><span>{exit.soldOn}</span><span>{exit.quantity.toLocaleString("en-IN")} shares</span><span>@ {price(exit.exitPrice)}</span><span className={exit.realizedPnlValue >= 0 ? "text-emerald-300" : "text-rose-300"}>{money(exit.realizedPnlValue, trade.currency)}</span><span className="text-white/40">{exit.reason ?? "Sale"}</span><details className="sm:col-span-5"><summary className="min-h-9 cursor-pointer list-none rounded-lg px-2 py-2 font-semibold text-[var(--ig-accent)] hover:bg-white/5 [&::-webkit-details-marker]:hidden">Edit sale</summary><form action={updateSwingTradeSale} className="mt-2 grid gap-3 rounded-lg border border-white/10 bg-black/30 p-3 sm:grid-cols-2 lg:grid-cols-5"><input type="hidden" name="tradeId" value={trade.id} /><input type="hidden" name="saleId" value={exit.id} /><input type="hidden" name="market" value={trade.market} /><Field label="Sale date"><input name="soldOn" type="date" required min={trade.boughtOn} max={today} defaultValue={exit.soldOn} className="field" /></Field><Field label={`Quantity (max ${(trade.remainingQuantity + exit.quantity).toLocaleString("en-IN")})`}><input name="soldQuantity" type="number" min="0.000001" max={trade.remainingQuantity + exit.quantity} step="any" required defaultValue={exit.quantity} className="field" /></Field><Field label="Sale price"><input name="exitPrice" type="number" min="0.000001" step="any" required defaultValue={exit.exitPrice} className="field" /></Field><Field label="Reason"><select name="saleReason" defaultValue={exit.reason ?? "Manual exit"} className="field bg-[#090c12]"><option>Partial profit booking</option><option>Target reached</option><option>Trailing stop</option><option>Stop loss</option><option>Holding window expired</option><option>Manual exit</option></select></Field><PendingSubmit className="h-11 self-end rounded-lg border border-[var(--ig-accent)]/40 bg-[var(--ig-accent)]/10 px-4 font-semibold text-[var(--ig-accent)] hover:bg-[var(--ig-accent)]/15">Save sale</PendingSubmit></form></details></div></div>)}</div></details>}
      <div className="mt-3 border-t border-white/5 pt-2">
        <details>
          <summary className="min-h-10 cursor-pointer list-none rounded-lg px-3 py-2.5 text-sm font-semibold text-white/55 hover:bg-white/5 hover:text-white [&::-webkit-details-marker]:hidden">Edit trade</summary>
          <form action={updateSwingTrade} className="mt-2 grid gap-3 rounded-lg border border-white/10 bg-black/25 p-3 sm:grid-cols-2 lg:grid-cols-4">
            <input type="hidden" name="tradeId" value={trade.id} />
            <input type="hidden" name="market" value={trade.market} />
            <Field label="Purchase date"><input name="boughtOn" type="date" required max={today} defaultValue={trade.boughtOn} className="field" /></Field>
            <Field label="Buy price"><input name="buyPrice" type="number" min="0.000001" step="any" required defaultValue={trade.buyPrice} className="field" /></Field>
            <Field label="Original quantity"><input name="quantity" type="number" min={Math.max(0.000001, trade.soldQuantity)} step="any" required defaultValue={trade.quantity} className="field" /></Field>
            {trade.status === "CLOSED" && trade.exits.length === 0 && <>
              <Field label="Exit date"><input name="closedOn" type="date" required min={trade.boughtOn} max={today} defaultValue={trade.closedOn ?? ""} className="field" /></Field>
              <Field label="Exit price"><input name="exitPrice" type="number" min="0.000001" step="any" required defaultValue={trade.exitPrice ?? ""} className="field" /></Field>
              <Field label="Exit reason"><select name="closeReason" defaultValue={trade.closeReason ?? "Manual exit"} className="field bg-[#090c12]"><option>Target reached</option><option>Trailing stop</option><option>Stop loss</option><option>Holding window expired</option><option>Manual exit</option></select></Field>
            </>}
            <Field label="Notes"><input name="notes" maxLength={500} defaultValue={trade.notes ?? ""} className="field" /></Field>
            <PendingSubmit className="h-11 self-end rounded-lg border border-[var(--ig-accent)]/40 bg-[var(--ig-accent)]/10 px-4 text-sm font-semibold text-[var(--ig-accent)] hover:bg-[var(--ig-accent)]/15">Save changes</PendingSubmit>
          </form>
        </details>
        <DeleteTradeButton tradeId={trade.id} market={trade.market} ticker={trade.ticker} />
      </div>
    </article>
  );
}

function GttProtectionPanel({ trade }: { trade: SwingLedgerTrade }) {
  const needsUpdate = trade.gttUpdateRequired;
  return <div className={`mt-4 rounded-lg border p-4 ${needsUpdate ? "border-amber-400/35 bg-amber-400/[0.08]" : "border-emerald-400/20 bg-emerald-400/[0.04]"}`}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <div className={`text-xs font-bold uppercase tracking-[0.14em] ${needsUpdate ? "text-amber-200" : "text-emerald-300"}`}>
          {needsUpdate ? "Broker action required" : "GTT protection current"}
        </div>
        <div className="mt-1 text-base font-bold text-white/85">
          {needsUpdate
            ? `Update GTT stop to ${price(trade.recommendedGttStop)}`
            : `Tracked GTT stop ${price(trade.recordedGttStop)}`}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-white/45">
          {trade.breakEvenActivated
            ? "The trade crossed 0.75R, so capital protection has ratcheted to at least the buy price. The level can rise but never fall."
            : "Protection remains volatility-based until the trade reaches 0.75R."}
          {needsUpdate && ` Last recorded GTT: ${price(trade.recordedGttStop)}.`}
        </p>
      </div>
      {needsUpdate && <form action={confirmSwingTradeGtt}>
        <input type="hidden" name="tradeId" value={trade.id} />
        <input type="hidden" name="market" value={trade.market} />
        <input type="hidden" name="gttStop" value={trade.recommendedGttStop} />
        <PendingSubmit closeOnDone={false} pendingLabel="Recording GTT…" className="min-h-11 rounded-lg border border-amber-300/35 bg-amber-300/10 px-4 text-sm font-bold text-amber-100 hover:bg-amber-300/15">
          I updated GTT to {price(trade.recommendedGttStop)}
        </PendingSubmit>
      </form>}
    </div>
    <p className="mt-3 border-t border-white/8 pt-2 text-[10px] leading-relaxed text-white/35">
      Update the order in ICICI Direct first, then confirm here. InvestoGenie does not place or modify broker orders. Gaps, circuits, slippage, and exchange restrictions can still prevent execution at the trigger.
    </p>
  </div>;
}

function RiskWatchBanner({ trade }: { trade: SwingLedgerTrade }) {
  const watch = trade.riskWatch ?? buildTradeRiskWatch({
    ticker: trade.ticker,
    status: trade.status,
    direction: trade.direction,
    currency: trade.currency,
    currentPrice: trade.currentPrice,
    projectedStop: trade.projectedStop,
    effectiveTrailingStop: trade.effectiveTrailingStop,
    projectedTarget: trade.projectedTarget,
    remainingQuantity: trade.remainingQuantity,
    progressState: trade.progress.state,
    risk: trade.risk,
    revisedPlan: trade.revisedPlan,
  });
  if (!watch) return null;
  const tone = watch.level === "BREACHED" || watch.level === "ACTION_REQUIRED"
    ? "border-rose-500/35 bg-rose-500/[0.10] text-rose-100"
    : watch.level === "NEAR_STOP" || watch.level === "CAUTION"
      ? "border-amber-400/35 bg-amber-500/[0.08] text-amber-100"
      : watch.level === "TARGET_HIT"
        ? "border-cyan-400/35 bg-cyan-500/[0.08] text-cyan-100"
        : watch.level === "UNVERIFIED"
          ? "border-white/15 bg-white/[0.04] text-white/75"
          : "border-emerald-400/30 bg-emerald-500/[0.06] text-emerald-100";
  const badgeTone = watch.level === "BREACHED" || watch.level === "ACTION_REQUIRED"
    ? "border-rose-400/45 bg-rose-500/20 text-rose-100"
    : watch.level === "NEAR_STOP" || watch.level === "CAUTION"
      ? "border-amber-300/45 bg-amber-400/15 text-amber-100"
      : watch.level === "TARGET_HIT"
        ? "border-cyan-300/45 bg-cyan-400/15 text-cyan-100"
        : watch.level === "UNVERIFIED"
          ? "border-white/25 bg-white/10 text-white/70"
          : "border-emerald-300/40 bg-emerald-400/15 text-emerald-100";
  return (
    <div className={`mt-4 rounded-lg border px-4 py-3 ${tone}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[10px] font-bold uppercase tracking-[0.16em] opacity-75">Risk watch · auto-monitored</span>
        <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${badgeTone}`}>
          {watch.badgeLabel}
        </span>
      </div>
      <div className="mt-1.5 text-sm font-bold">{watch.headline}</div>
      <p className="mt-1 text-xs leading-relaxed opacity-90">{watch.requiredAction}</p>
    </div>
  );
}

function RevisedPlanPanel({ trade }: { trade: SwingLedgerTrade }) {
  const plan = trade.revisedPlan;
  const exitNow = plan.action === "EXIT";
  const actionCopy = exitNow
    ? `Exit the remaining ${trade.remainingQuantity.toLocaleString("en-IN")} shares at the next executable market price. Do not wait for the frozen target.`
    : plan.action === "PROTECT_RECOVERY" && (trade.currentPrice ?? 0) > trade.buyPrice
      ? `Manage the remaining ${trade.remainingQuantity.toLocaleString("en-IN")} shares on the revised plan: protect at ${price(plan.protectiveStop)} and use the volatility and past-movement targets as exit references.`
      : plan.action === "PROTECT_RECOVERY"
      ? `The original stop was missed. If you continue holding, use ${price(plan.protectiveStop)} as protection and treat the recovery objectives as exit references, not a restored trade setup.`
      : plan.action === "PROTECT_PROFIT"
        ? `Protect the gain on the remaining ${trade.remainingQuantity.toLocaleString("en-IN")} shares at ${price(plan.protectiveStop)}; there is no approved higher target yet.`
        : plan.action === "EXTEND_RUNNER"
          ? `Hold the remaining ${trade.remainingQuantity.toLocaleString("en-IN")} shares toward ${price(plan.revisedTarget)}, with ${price(plan.protectiveStop)} as the controlling exit.`
          : `Continue with the frozen plan: target ${price(plan.revisedTarget)} and exit protection at ${price(plan.protectiveStop)}.`;
  const tone = plan.action === "EXIT"
    ? "border-rose-500/30 bg-rose-500/[0.08] text-rose-200"
    : plan.action === "PROTECT_RECOVERY" || plan.action === "PROTECT_PROFIT"
      ? "border-amber-500/25 bg-amber-500/[0.06] text-amber-200"
      : plan.action === "EXTEND_RUNNER"
        ? "border-cyan-400/25 bg-cyan-400/[0.06] text-cyan-200"
        : "border-white/10 bg-white/[0.025] text-white/75";
  return (
    <div className={`mt-4 rounded-lg border p-4 ${tone}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[10px] font-bold uppercase tracking-[0.16em] opacity-60">Live revised plan</div>
          <h4 className="mt-1 text-sm font-bold">{plan.label}</h4>
        </div>
        {plan.originalPlanBreached && <span className="rounded-full border border-amber-300/30 bg-amber-300/10 px-3 py-1 text-[10px] font-bold uppercase tracking-wide text-amber-100">Held through original stop</span>}
      </div>
      <div className={`mt-3 rounded-lg border px-3 py-3 ${exitNow ? "border-rose-400/35 bg-rose-500/10" : "border-current/15 bg-black/20"}`}>
        <div className="text-[10px] font-bold uppercase tracking-[0.16em] opacity-60">Action now</div>
        <p className="mt-1 text-sm font-bold leading-relaxed">{actionCopy}</p>
        {exitNow && <p className="mt-1 text-xs text-white/55">This is an exit instruction for the current swing trade, not a prediction that the stock cannot rise further.</p>}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Metric label={exitNow ? "Old target · reference only" : "Frozen target"} value={price(trade.projectedTarget)} tone="muted" />
        <Metric label={plan.action === "PROTECT_RECOVERY" ? "Volatility target" : "Revised objective"} value={price(plan.revisedTarget)} tone={plan.revisedTarget ? "good" : "muted"} />
        <Metric label={exitNow ? "Old stop · no longer actionable" : "Protect at"} value={exitNow ? "—" : price(plan.protectiveStop)} tone={exitNow ? "muted" : "warn"} />
        <Metric label="Upside left" value={pct(plan.remainingUpsidePct)} tone={(plan.remainingUpsidePct ?? 0) > 0 ? "good" : "muted"} />
      </div>
      {plan.action !== "UNAVAILABLE" && (plan.historicalTarget !== null || plan.high52w !== null) && (
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Metric
            label={`Past-path peak · ${plan.historicalSampleSize || 0} analogues`}
            value={
              plan.historicalMedianTarget && plan.historicalTarget && plan.historicalMedianTarget !== plan.historicalTarget
                ? `${price(plan.historicalMedianTarget)} – ${price(plan.historicalTarget)}`
                : price(plan.historicalTarget ?? plan.historicalMedianTarget ?? null)
            }
            tone={plan.historicalTarget || plan.historicalMedianTarget ? "good" : "muted"}
          />
          <Metric
            label="Est. days to peak"
            value={plan.historicalDaysToPeak !== null && plan.historicalDaysToPeak !== undefined ? `~${plan.historicalDaysToPeak} sessions` : "—"}
            tone="muted"
          />
          <Metric
            label="Typical pullback"
            value={
              plan.historicalTypicalPullbackPct !== null && plan.historicalTypicalPullbackPct !== undefined
                ? `${plan.historicalTypicalPullbackPct.toFixed(1)}%${plan.historicalTypicalPullbackPrice ? ` (${price(plan.historicalTypicalPullbackPrice)})` : ""}`
                : "—"
            }
            tone="warn"
          />
          <Metric
            label="52W high · 6M trend"
            value={
              plan.high52w !== null && plan.high52w !== undefined
                ? `${price(plan.high52w)}${plan.sixMonthReturnPct !== null && plan.sixMonthReturnPct !== undefined ? ` · ${plan.sixMonthReturnPct >= 0 ? "+" : ""}${plan.sixMonthReturnPct.toFixed(0)}%` : ""}`
                : "—"
            }
            tone={(plan.sixMonthReturnPct ?? 0) >= 0 ? "good" : "muted"}
          />
        </div>
      )}
      <ul className="mt-3 space-y-1 text-xs leading-relaxed text-white/65">
        {plan.reasons.map((reason) => <li key={reason}>• {reason}</li>)}
      </ul>
      <p className="mt-3 text-[11px] text-white/35">The frozen entry plan remains unchanged. Revised objectives are advisory guidance for the remaining quantity, not guaranteed prices or automatic broker orders.{plan.historicalTarget ? ` Historical path metrics use up to ${plan.historicalSampleSize || 20} spaced prior momentum-and-volatility windows over ${plan.historicalHorizon} sessions (median to 60th-percentile intraday peak MFE, not a guaranteed exit${plan.historicalEndReturnPct !== null && plan.historicalEndReturnPct !== undefined ? `; median window-end return ${plan.historicalEndReturnPct >= 0 ? "+" : ""}${plan.historicalEndReturnPct.toFixed(1)}%` : ""}).` : ""}</p>
    </div>
  );
}

function TradeRiskPanel({ trade }: { trade: SwingLedgerTrade }) {
  const targetExtension = trade.progress.state === "TARGET_REACHED" && trade.revisedPlan.action === "EXTEND_RUNNER";
  const riskOff = trade.risk.state === "RISK_OFF" && !targetExtension;
  const panelClass = riskOff
    ? "border-rose-500/30 bg-rose-500/[0.08]"
    : trade.risk.state === "CAUTION" || trade.risk.coverageWarning
      ? "border-amber-500/25 bg-amber-500/[0.06]"
      : "border-emerald-500/25 bg-emerald-500/[0.05]";
  const recommendation = targetExtension
    ? "TARGET REACHED"
    : trade.risk.recommendation === "EXIT"
    ? "EXIT"
    : trade.risk.recommendation === "STAY_CAUTION" ? "STAY / CAUTION" : "STAY";
  const headingClass = targetExtension
    ? "text-cyan-200"
    : riskOff
    ? "text-rose-200"
    : trade.risk.recommendation === "STAY_CAUTION" ? "text-amber-200" : "text-emerald-200";
  return (
    <details className={`mt-4 rounded-lg border ${panelClass}`}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <span className={`text-sm font-bold ${headingClass}`}>News &amp; AI evidence</span>
        <span className="text-xs font-semibold text-white/55">{recommendation} · score {trade.risk.newsAdjustment >= 0 ? "+" : ""}{trade.risk.newsAdjustment.toFixed(1)}</span>
      </summary>
      <div className="border-t border-white/10 p-4">
        <div className="flex gap-3 font-mono text-[11px] text-white/55">
          {trade.risk.stockMove1dPct !== null && <span>Stock 1d {pct(trade.risk.stockMove1dPct)}</span>}
          {trade.risk.stockMove2dPct !== null && <span>Stock 2d {pct(trade.risk.stockMove2dPct)}</span>}
          {trade.risk.marketMove1dPct !== null && <span>Market 1d {pct(trade.risk.marketMove1dPct)}</span>}
          {trade.risk.marketMove2dPct !== null && <span>Market 2d {pct(trade.risk.marketMove2dPct)}</span>}
        </div>
      {trade.risk.reasons.length > 0 && <ul className="mt-2 space-y-1 text-sm text-white/75">
        {trade.risk.reasons.map((reason) => <li key={reason}>• {reason}</li>)}
      </ul>}
      {trade.risk.reasons.length === 0 && <p className="mt-2 text-sm text-white/70">
        No strategy exit condition, material adverse movement, or AI-classified negative event is currently detected.
      </p>}
      {trade.risk.coverageWarning && <p className="mt-2 text-xs font-medium text-amber-200/80">
        {trade.risk.coverageWarning} <a href="/settings" className="underline underline-offset-2">Open Settings</a>
      </p>}
      {trade.risk.newsAsOf && <p className="mt-2 text-[11px] text-white/35">
        News and AI last assessed {new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(trade.risk.newsAsOf))} IST
      </p>}
      {trade.risk.evidence.length > 0 && <div className="mt-3 border-t border-white/10 pt-2">
        <div className="text-[10px] font-bold uppercase tracking-[0.14em] text-white/35">Recent evidence</div>
        <div className="mt-1 space-y-1.5">
          {trade.risk.evidence.map((item) => <a key={`${item.url}-${item.publishedAt}`} href={item.url} target="_blank" rel="noreferrer" className="block text-xs text-white/60 hover:text-white hover:underline">
            {item.direction === "NEGATIVE" ? "Negative" : item.direction === "POSITIVE" ? "Positive" : "Neutral"}: {item.title}
          </a>)}
        </div>
      </div>}
      <p className="mt-3 text-[11px] text-white/35">This assessment does not rewrite the frozen strategy plan or guarantee an outcome.</p>
      </div>
    </details>
  );
}

function Metric({ label, value, tone = "muted" }: { label: string; value: string; tone?: "good" | "bad" | "warn" | "muted" }) {
  const color = tone === "good" ? "text-emerald-300" : tone === "bad" ? "text-rose-300" : tone === "warn" ? "text-amber-300" : "text-white/85";
  return <div className="rounded-lg bg-black/25 px-3 py-2"><div className="text-[10px] uppercase tracking-wide text-white/35">{label}</div><div className={`mt-1 text-sm font-semibold tabular-nums ${color}`}>{value}</div></div>;
}
