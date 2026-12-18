import type { MomentumRotationSleeve } from "@/lib/momentumRotation";

export default function MomentumRotationCard({ sleeve }: { sleeve: MomentumRotationSleeve }) {
  const deployed = sleeve.regime === "DEPLOY_TOP_5";
  const cashShield = sleeve.regime === "CASH_SHIELD";

  return (
    <section className="mb-8 rounded-2xl border border-white/10 bg-white/[0.03] p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-300/80">
            Core Sleeve · Bi-Weekly Risk-Adjusted Momentum Rotation
          </p>
          <h2 className="mt-1 text-xl font-bold text-white">
            Top 5 Liquid Leaders ({sleeve.rebalanceCadenceSessions}-Session Rebalance)
          </h2>
          <p className="mt-1 text-xs text-white/55">
            Ranks liquid stocks above SMA50 &amp; SMA200 (never extended &gt;15% above SMA20) by 60-day return / 20-day volatility.
            Automatically shifts to 100% cash when {sleeve.benchmarkTicker} is below its 50-day average.
          </p>
        </div>
        <span
          className={`rounded-full border px-3 py-1 text-xs font-bold ${
            deployed
              ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
              : cashShield
                ? "border-rose-400/40 bg-rose-500/15 text-rose-200"
                : "border-amber-400/40 bg-amber-500/10 text-amber-200"
          }`}
        >
          {deployed
            ? `ACTIVE · ${sleeve.benchmarkTicker} > 50DMA`
            : cashShield
              ? `100% CASH SHIELD · ${sleeve.benchmarkTicker} < 50DMA`
              : "BENCHMARK UNVERIFIED"}
        </span>
      </div>

      {sleeve.benchmarkClose !== null && sleeve.benchmarkSma50 !== null && (
        <p className="mt-3 text-xs text-white/50">
          {sleeve.benchmarkTicker}: <span className="font-semibold text-white/85">{sleeve.benchmarkClose.toFixed(2)}</span> vs 50DMA{" "}
          <span className="font-semibold text-white/85">{sleeve.benchmarkSma50.toFixed(2)}</span>
          {sleeve.asOfDate ? ` · As of ${sleeve.asOfDate}` : ""}
        </p>
      )}

      {cashShield ? (
        <div className="mt-4 rounded-xl border border-rose-400/25 bg-rose-500/[0.06] p-4 text-xs text-rose-200">
          Benchmark is below its 50-day moving average. Core Rotation Sleeve is in <strong>100% Cash Shield</strong> mode until {sleeve.benchmarkTicker} reclaims its 50DMA.
        </div>
      ) : sleeve.picks.length === 0 ? (
        <p className="mt-4 text-xs text-white/45">No qualifying liquid leaders found for the current session.</p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/10 text-white/50">
                <th className="py-2 pr-3 font-medium">Stock</th>
                <th className="py-2 px-2 text-right font-medium">Price</th>
                <th className="py-2 px-2 text-right font-medium">60D Return</th>
                <th className="py-2 px-2 text-right font-medium">20D Daily Vol</th>
                <th className="py-2 px-2 text-right font-medium">Risk-Adj Score</th>
                <th className="py-2 px-2 text-right font-medium">vs SMA20</th>
                <th className="py-2 pl-2 text-right font-medium">Target Wt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {sleeve.picks.map((pick) => (
                <tr key={pick.assetId}>
                  <td className="py-2.5 pr-3">
                    <div className="font-semibold text-white">{pick.ticker}</div>
                    <div className="text-[11px] text-white/45">{pick.sector ?? pick.name}</div>
                  </td>
                  <td className="py-2.5 px-2 text-right text-white/85">{pick.price.toFixed(2)}</td>
                  <td className="py-2.5 px-2 text-right font-semibold text-emerald-300">+{pick.return60dPct.toFixed(1)}%</td>
                  <td className="py-2.5 px-2 text-right text-white/70">{pick.volatility20dPct.toFixed(2)}%</td>
                  <td className="py-2.5 px-2 text-right font-bold text-amber-200">{pick.riskAdjScore.toFixed(1)}</td>
                  <td className="py-2.5 px-2 text-right text-white/75">+{pick.distanceSma20Pct.toFixed(1)}%</td>
                  <td className="py-2.5 pl-2 text-right font-semibold text-white">{pick.targetWeightPct.toFixed(0)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
