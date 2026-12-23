import { notFound, redirect } from "next/navigation";
import AppShell from "@/components/app/AppShell";
import { getSessionUser } from "@/lib/auth";
import { normalizeMarket } from "@/lib/markets";
import { getTopPicks, topPickQuoteTime, type TopPickItem } from "@/lib/topPicks";
import { getCycleModelReport } from "@/lib/cycleModelReport";
import {
  TopPicksChartButton,
  TopPicksChartCard,
  TopPicksChartProvider,
  TopPicksChartRow,
} from "@/components/charts/TopPicksChartProvider";

export const dynamic = "force-dynamic";

function formatPrice(value: number | null, market: "IN" | "US"): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const prefix = market === "IN" ? "₹" : "$";
  return `${prefix}${value.toLocaleString(market === "IN" ? "en-IN" : "en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

const BADGE_CLASSES: Record<TopPickItem["badgeTone"], string> = {
  emerald: "border-emerald-400/40 bg-emerald-500/15 text-emerald-200",
  cyan: "border-cyan-400/40 bg-cyan-500/15 text-cyan-200",
  gold: "border-amber-300/45 bg-amber-400/15 text-amber-200",
  amber: "border-orange-300/40 bg-orange-500/15 text-orange-200",
};

export default async function TopPicksPage({
  params,
}: {
  params: Promise<{ market: string }>;
}) {
  const { market: marketParam } = await params;
  const market = normalizeMarket(marketParam);
  if (!market) notFound();
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const [data, cycleReport] = await Promise.all([
    getTopPicks(market, user.id),
    getCycleModelReport(market),
  ]);
  const statusStyles =
    data.marketStatus.tone === "GOOD"
      ? "border-emerald-400/35 bg-emerald-500/[0.08]"
      : data.marketStatus.tone === "CASH"
        ? "border-rose-400/35 bg-rose-500/[0.08]"
        : "border-amber-400/35 bg-amber-500/[0.07]";
  const statusPill =
    data.marketStatus.tone === "GOOD"
      ? "border-emerald-400/40 bg-emerald-500/20 text-emerald-200"
      : data.marketStatus.tone === "CASH"
        ? "border-rose-400/40 bg-rose-500/20 text-rose-200"
        : "border-amber-400/40 bg-amber-500/20 text-amber-200";

  return (
    <AppShell
      email={user.email ?? ""}
      market={market}
      active="top-picks"
      title="Today's Top Picks"
      subtitle="One unified shortlist — the app checks market health, filters out already-extended spikes, and explains why each stock qualified."
    >
      {market === "IN" && data.picks.length > 0 && !data.picks.some((pick) => pick.cappedEntry?.state === "Entry zone") && (
        <p className="mb-4 text-sm text-white/65">No verified entries inside the price cap.</p>
      )}
      <TopPicksChartProvider>
      <div className="space-y-6">
        {/* Market Health Banner */}
        <section className={`rounded-2xl border p-5 sm:p-6 ${statusStyles}`}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-2xl">
              <span className={`inline-block rounded-full border px-3 py-1 text-xs font-bold ${statusPill}`}>
                {data.marketStatus.label}
              </span>
              <h2 className="mt-3 text-lg font-bold text-white sm:text-xl">
                {data.marketStatus.headline}
              </h2>
              <p className="mt-1.5 text-sm leading-relaxed text-white/70">
                {data.marketStatus.guidance}
              </p>
            </div>
            <div className="flex flex-wrap gap-3 text-xs">
              {data.marketStatus.benchmarkPrice !== null && (
                <div className="rounded-xl border border-white/10 bg-black/30 px-3.5 py-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45">
                    {data.marketStatus.benchmarkTicker}
                  </div>
                  <div className="mt-1 text-sm font-bold text-white">
                    {data.marketStatus.benchmarkPrice.toFixed(2)}
                    {data.marketStatus.benchmarkSma50 !== null && (
                      <span className="ml-1.5 text-[11px] font-normal text-white/55">
                        (50DMA {data.marketStatus.benchmarkSma50.toFixed(0)})
                      </span>
                    )}
                  </div>
                </div>
              )}
              {data.marketStatus.breadthPct !== null && (
                <div className="rounded-xl border border-white/10 bg-black/30 px-3.5 py-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45">
                    Market Breadth
                  </div>
                  <div className="mt-1 text-sm font-bold text-white">
                    {data.marketStatus.breadthPct.toFixed(0)}% positive
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Pick Cards */}
        {data.picks.length === 0 ? (
          <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-8 text-center">
            <h3 className="text-lg font-bold text-white">No high-conviction picks right now</h3>
            <p className="mx-auto mt-2 max-w-lg text-sm text-white/55">
              Every candidate was filtered out for being overextended, low-quality, or against the current market regime.
              Sitting in cash when setups are poor is part of protecting your capital.
            </p>
          </section>
        ) : (
          <div className="grid gap-5 lg:grid-cols-2">
            {data.picks.map((pick, idx) => {
              const quoteTime = topPickQuoteTime(pick, market);
              return (
                <TopPicksChartCard
                  key={`${pick.category}:${pick.assetId}`}
                  symbol={{ ticker: pick.ticker, exchange: pick.exchange, market }}
                  className="flex flex-col justify-between rounded-2xl border border-white/10 bg-white/[0.03] p-5 sm:p-6"
                >
                  <div>
                    {/* Card Header */}
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-white/40">#{idx + 1}</span>
                          <h3 className="text-xl font-black tracking-tight text-white">{pick.ticker}</h3>
                          <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${BADGE_CLASSES[pick.badgeTone]}`}>
                            {pick.categoryLabel}
                          </span>
                          <TopPicksChartButton symbol={{ ticker: pick.ticker, exchange: pick.exchange, market }} />
                        </div>
                        <p className="mt-1 text-xs text-white/55">
                          {pick.name}{pick.sector ? ` · ${pick.sector}` : ""} · {pick.exchange}
                        </p>
                      </div>
                      <div className="text-right">
                        <div className="text-lg font-extrabold text-white">
                          {formatPrice(market === "IN" ? (pick.cappedEntry?.ask ?? null) : pick.price, market)}
                        </div>
                        <div className="text-xs text-white/60">
                          {market === "IN"
                            ? (quoteTime ? `Verified ask · ${quoteTime}` : "Verified ask unavailable")
                            : "Latest reference price"}
                        </div>
                        {market === "IN" && quoteTime === null && <div className="mt-1 text-xs text-white/55">
                          Reference price {formatPrice(pick.price, market)}
                        </div>}
                        <div className="mt-0.5 text-xs font-semibold text-white/55">
                          Score <span className="text-amber-300">{pick.score}</span>/100
                        </div>
                      </div>
                    </div>

                    {/* Plain-English One-Liner */}
                    <p className="mt-3 rounded-xl border border-white/10 bg-black/25 px-3.5 py-2.5 text-sm font-medium text-white/90">
                      {pick.cappedEntry?.state ?? "Watch only"} · {pick.headline}
                    </p>

                    {/* 5-Box Plan Strip */}
                    <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
                      <div className="rounded-xl border border-white/10 bg-black/30 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45">Trigger</div>
                        <div className="mt-1 text-sm font-bold text-white">{formatPrice(pick.entryPrice, market)}</div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-black/30 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45">Maximum Entry</div>
                        <div className="mt-1 text-sm font-bold text-white">{formatPrice(pick.cappedEntry?.maximumEntry ?? null, market)}</div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-black/30 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45">Stop Loss</div>
                        <div className="mt-1 text-sm font-bold text-rose-300">
                          {pick.stopLoss !== null ? formatPrice(pick.stopLoss, market) : "—"}
                        </div>
                        {pick.stopRiskPct !== null && (
                          <div className="text-[10px] text-rose-200/70">-{pick.stopRiskPct.toFixed(1)}% risk</div>
                        )}
                      </div>
                      <div className="rounded-xl border border-white/10 bg-black/30 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45">Resistance</div>
                        <div className="mt-1 text-sm font-bold text-emerald-300">
                          {pick.targetPrice !== null ? formatPrice(pick.targetPrice, market) : "Bi-Weekly"}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-black/30 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45">Horizon</div>
                        <div className="mt-1 text-sm font-bold text-white/90">{pick.holdingHorizon}</div>
                      </div>
                    </div>

                    {/* Why This Stock Was Picked */}
                    {pick.whyPicked.length > 0 && <div className="mt-4">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-white/55">
                        Why this stock was picked
                      </h4>
                      <ul className="mt-2 space-y-2">
                        {pick.whyPicked.map((reason, rIdx) => (
                          <li key={rIdx} className="flex items-start gap-2 text-xs leading-relaxed text-white/80">
                            <span className="mt-0.5 text-emerald-300">✓</span>
                            <span>{reason}</span>
                          </li>
                        ))}
                      </ul>
                    </div>}
                  </div>

                  {/* Exit & Risk Footer */}
                  <div className="mt-4 space-y-1.5 border-t border-white/10 pt-3 text-xs">
                    <div className="text-white/75">
                      <span className="font-semibold text-white/50">Exit plan:</span> {pick.exitRule}
                    </div>
                    <div className="text-rose-200/80">
                      <span className="font-semibold text-rose-300/90">Risk watch:</span> {pick.riskWatch}
                    </div>
                  </div>
                </TopPicksChartCard>
              );
            })}
          </div>
        )}

        {/* Proven Core Sleeve: Bi-Weekly Risk-Adjusted Momentum Rotation */}
        {data.coreSleeve && (
          <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-amber-300/80">
                  Core Rotation Sleeve · Bi-Weekly Rebalance (Always Visible)
                </p>
                <h2 className="mt-1 text-xl font-bold text-white">
                  Top 5 Smooth Stage-2 Leaders
                </h2>
                <p className="mt-1 text-xs text-white/55">
                  Equal-weight (20% each) · reviewed every 10 trading sessions while {data.coreSleeve.benchmarkTicker} stays above its 50-day average
                  {data.coreSleeve.benchmarkClose !== null && data.coreSleeve.benchmarkSma50 !== null
                    ? ` (${data.coreSleeve.benchmarkClose.toFixed(2)} vs 50DMA ${data.coreSleeve.benchmarkSma50.toFixed(2)})`
                    : ""}.
                </p>
              </div>
              <span
                className={`rounded-full border px-3 py-1 text-xs font-bold ${
                  data.coreSleeve.regime === "DEPLOY_TOP_5"
                    ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
                    : "border-rose-400/40 bg-rose-500/15 text-rose-200"
                }`}
              >
                {data.coreSleeve.regime === "DEPLOY_TOP_5" ? "DEPLOY TOP 5" : data.coreSleeve.regime === "CASH_SHIELD" ? "CASH SHIELD" : "UNVERIFIED"}
              </span>
            </div>

            {data.coreSleeve.regime === "DEPLOY_TOP_5" && data.coreSleeve.picks.length > 0 ? (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-white/10 text-white/50">
                      <th className="py-2 pr-3 font-medium">Stock</th>
                      <th className="py-2 px-2 text-right font-medium">Close</th>
                      <th className="py-2 px-2 text-right font-medium">60D Return</th>
                      <th className="py-2 px-2 text-right font-medium">20D Volatility</th>
                      <th className="py-2 px-2 text-right font-medium">vs 20DMA</th>
                      <th className="py-2 pl-2 text-right font-medium">Target Weight</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {data.coreSleeve.picks.map((p) => (
                      <TopPicksChartRow
                        key={p.assetId}
                        symbol={{ ticker: p.ticker, exchange: p.exchange, market }}
                      >
                        <td className="py-2.5 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-white">{p.ticker}</span>
                            <TopPicksChartButton symbol={{ ticker: p.ticker, exchange: p.exchange, market }} />
                          </div>
                          <div className="text-[11px] text-white/45">{p.sector ?? p.name}</div>
                        </td>
                        <td className="py-2.5 px-2 text-right tabular-nums text-white/85">{formatPrice(p.price, market)}</td>
                        <td className="py-2.5 px-2 text-right tabular-nums text-emerald-300">+{p.return60dPct.toFixed(1)}%</td>
                        <td className="py-2.5 px-2 text-right tabular-nums text-white/80">{p.volatility20dPct.toFixed(2)}%</td>
                        <td className="py-2.5 px-2 text-right tabular-nums text-white/80">
                          {p.distanceSma20Pct >= 0 ? "+" : ""}{p.distanceSma20Pct.toFixed(1)}%
                        </td>
                        <td className="py-2.5 pl-2 text-right tabular-nums font-bold text-amber-200">{p.targetWeightPct.toFixed(0)}%</td>
                      </TopPicksChartRow>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mt-3 text-xs text-white/60">
                {data.coreSleeve.regime === "CASH_SHIELD"
                  ? `Cash shield active — ${data.coreSleeve.benchmarkTicker} is below its 50-day average.`
                  : "Benchmark data unavailable — awaiting next completed session."}
              </p>
            )}
          </section>
        )}

        {/* Cycle Rebound Radar (Multi-Year Wave-Cycle ML Model) */}
        {cycleReport && cycleReport.candidates.length > 0 && (
          <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-cyan-300/80">
                  Institutional Wave-Cycle ML · Multi-Year Trained ({cycleReport.date_range?.[0] ?? "2024"} → {cycleReport.date_range?.[1] ?? "Now"})
                </p>
                <h2 className="mt-1 text-xl font-bold text-white">
                  Cycle Rebound Radar (Pullbacks Drying Up Above 200DMA)
                </h2>
                <p className="mt-1 text-xs text-white/55">
                  Trained on {cycleReport.samples.toLocaleString()} historical pullback cycles across {cycleReport.assets_loaded} liquid stocks
                  {cycleReport.oos_auc != null ? ` · OOS AUC ${cycleReport.oos_auc.toFixed(3)}` : ""}
                  {cycleReport.top_quartile_win_pct != null && cycleReport.bottom_quartile_win_pct != null
                    ? ` · Top vs Bottom quartile win rate: ${cycleReport.top_quartile_win_pct.toFixed(0)}% vs ${cycleReport.bottom_quartile_win_pct.toFixed(0)}%`
                    : ""}.
                </p>
                {market === "IN" && cycleReport.delivery_model && (
                  <p className="mt-1 text-[11px] text-cyan-200/75">
                    {cycleReport.delivery_model.active
                      ? `Delivery features active automatically (${cycleReport.delivery_model.available_dates} dates · ${cycleReport.delivery_model.matched_samples.toLocaleString()} samples${cycleReport.delivery_model.comparison?.auc_delta != null ? ` · OOS AUC ${cycleReport.delivery_model.comparison.auc_delta >= 0 ? "+" : ""}${cycleReport.delivery_model.comparison.auc_delta.toFixed(3)}` : ""}).`
                      : cycleReport.delivery_model.status === "EVALUATED_REJECTED"
                        ? `Delivery auto-check ran (${cycleReport.delivery_model.available_dates} dates · ${cycleReport.delivery_model.matched_samples.toLocaleString()} samples): kept OHLCV-only until delivery improves paired OOS AUC & Brier.`
                        : `Delivery auto-trigger: collecting ${cycleReport.delivery_model.available_dates}/${cycleReport.delivery_model.required_dates} dates · ${cycleReport.delivery_model.matched_samples.toLocaleString()}/${cycleReport.delivery_model.required_samples.toLocaleString()} pullback samples (${cycleReport.delivery_model.progress_pct.toFixed(0)}%) — joins training automatically once ready and validated.`}
                  </p>
                )}
              </div>
              <span
                className={`rounded-full border px-3 py-1 text-xs font-bold ${
                  cycleReport.verdict === "VALIDATED_EDGE"
                    ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
                    : "border-amber-400/35 bg-amber-500/10 text-amber-200"
                }`}
              >
                {cycleReport.verdict === "VALIDATED_EDGE" ? "VALIDATED OOS EDGE" : "RESEARCH / OBSERVATION"}
              </span>
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-white/10 text-white/50">
                    <th className="py-2 pr-3 font-medium">Stock</th>
                    <th className="py-2 px-2 text-right font-medium">Close</th>
                    <th className="py-2 px-2 text-right font-medium">vs 20D High</th>
                    <th className="py-2 px-2 text-right font-medium">Vol Dry-Up</th>
                    <th className="py-2 px-2 text-right font-medium">Delivery</th>
                    <th className="py-2 px-2 text-right font-medium">Rebound Prob</th>
                    <th className="py-2 px-2 text-right font-medium">Own Median Bounce</th>
                    <th className="py-2 pl-2 text-right font-medium">Trigger (Prev High)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {cycleReport.candidates.slice(0, 10).map((c) => (
                    <TopPicksChartRow
                      key={c.asset_id}
                      symbol={{ ticker: c.ticker, exchange: market === "IN" ? "NSE" : "US", market }}
                    >
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-white">{c.ticker}</span>
                          <TopPicksChartButton symbol={{ ticker: c.ticker, exchange: market === "IN" ? "NSE" : "US", market }} />
                        </div>
                        <div className="text-[11px] text-white/45">{c.sector ?? c.name}</div>
                      </td>
                      <td className="py-2.5 px-2 text-right tabular-nums text-white/85">{formatPrice(c.price, market)}</td>
                      <td className="py-2.5 px-2 text-right tabular-nums text-rose-300">{c.dd_from_20d_high_pct.toFixed(1)}%</td>
                      <td className="py-2.5 px-2 text-right tabular-nums text-white/80">
                        {c.volume_dryup_ratio != null ? `${c.volume_dryup_ratio.toFixed(2)}x` : "—"}
                      </td>
                      <td className="py-2.5 px-2 text-right tabular-nums text-white/80">
                        {c.deliv_pct != null ? `${c.deliv_pct.toFixed(0)}%` : "—"}
                        {c.deliv_delta_10d != null && (
                          <span className={`ml-1 text-[10px] ${c.deliv_delta_10d >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                            ({c.deliv_delta_10d >= 0 ? "+" : ""}{c.deliv_delta_10d.toFixed(0)})
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right tabular-nums font-bold text-amber-200">
                        {c.rebound_prob_pct.toFixed(1)}%
                      </td>
                      <td className="py-2.5 px-2 text-right tabular-nums text-emerald-300">
                        {c.historical.median_bounce_pct != null
                          ? `+${c.historical.median_bounce_pct.toFixed(1)}% (~${c.historical.median_days_to_peak ?? "?"}d)`
                          : "—"}
                      </td>
                      <td className="py-2.5 pl-2 text-right tabular-nums text-white/85">
                        {formatPrice(c.prev_high, market)}
                      </td>
                    </TopPicksChartRow>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-[11px] text-white/45">
              Probabilities estimate +6% before -6% over 15 sessions from next-day open (net of 30 bps costs). Watch for a close back above Prev High with selling volume drying up. Observation-only — not financial advice.
            </p>
          </section>
        )}
      </div>
      </TopPicksChartProvider>
    </AppShell>
  );
}
