import { notFound, redirect } from "next/navigation";
import AppShell from "@/components/app/AppShell";
import { getSessionUser } from "@/lib/auth";
import { normalizeMarket } from "@/lib/markets";
import { getTopPicks, topPickQuoteTime, type TopPickItem } from "@/lib/topPicks";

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

  const data = await getTopPicks(market, user.id);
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
                <article
                  key={`${pick.category}:${pick.assetId}`}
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
                </article>
              );
            })}
          </div>
        )}
      </div>
    </AppShell>
  );
}
