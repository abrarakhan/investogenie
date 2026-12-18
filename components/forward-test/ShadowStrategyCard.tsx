import type { ShadowStrategySnapshot } from "@/lib/shadowStrategyReport";

const ARM_LABELS: Record<string, { title: string; subtitle: string }> = {
  GATE_OFF_TRAIL_OFF: { title: "Current Live Baseline", subtitle: "Frozen target & stop (no new gate)" },
  GATE_OFF_TRAIL_ON: { title: "Adaptive Trail Only", subtitle: "Monotonic trail, no entry gate" },
  GATE_ON_TRAIL_OFF: { title: "Delivery + Fade Gate", subtitle: "Rising delivery + low wick, frozen exits" },
  GATE_ON_TRAIL_ON: { title: "Gate + Adaptive Trail", subtitle: "Rising delivery + low wick + monotonic trail" },
};

const ARM_ORDER = ["GATE_OFF_TRAIL_OFF", "GATE_OFF_TRAIL_ON", "GATE_ON_TRAIL_OFF", "GATE_ON_TRAIL_ON"];

export default function ShadowStrategyCard({ report }: { report: ShadowStrategySnapshot | null }) {
  if (!report) return null;
  const ready = report.promotion.verdict === "READY_TO_PROMOTE";
  const checkedLabel = new Date(report.checkedAt).toLocaleString("en-IN", {
    day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
  });

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-300/80">
            Shadow Strategy Lab · Observation Only
          </p>
          <h2 className="mt-1 text-xl font-bold text-white">
            Revised Strategy vs. Live Baseline (Equal-Capital 2×2 Replay)
          </h2>
          <p className="mt-1 text-xs text-white/55">
            Live scanner gates and Trade Ledger frozen exits are untouched. Updated {checkedLabel} ·{" "}
            {report.reconciliation.entered_trades} entered labels ({report.reconciliation.strict_entries} strict) ·{" "}
            baseline parity drift{" "}
            {report.reconciliation.mean_abs_parity_drift_pct !== null
              ? `${report.reconciliation.mean_abs_parity_drift_pct.toFixed(3)}%`
              : "n/a"}{" "}
            · {report.oos_split.oos_dates} untouched OOS dates (post-exit purge).
          </p>
        </div>
        <span
          className={`rounded-full border px-3 py-1 text-xs font-bold ${
            ready
              ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
              : "border-amber-400/35 bg-amber-500/10 text-amber-200"
          }`}
        >
          {ready
            ? `READY TO SWITCH (${report.promotion.best_candidate_arm})`
            : `KEEP IN SHADOW · ${report.promotion.gates_passed}/${report.promotion.gates_total} GATES`}
        </span>
      </div>

      <div className="mt-5 overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-white/10 text-white/50">
              <th className="py-2 pr-3 font-medium">Strategy Arm (5-slot equal capital, daily MTM)</th>
              <th className="py-2 px-2 text-right font-medium">Completed</th>
              <th className="py-2 px-2 text-right font-medium">Net Ret (30bps)</th>
              <th className="py-2 px-2 text-right font-medium">50bps Stress</th>
              <th className="py-2 px-2 text-right font-medium">MTM Max DD</th>
              <th className="py-2 px-2 text-right font-medium">Win %</th>
              <th className="py-2 px-2 text-right font-medium">PF</th>
              <th className="py-2 pl-2 text-right font-medium">Exposure</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {ARM_ORDER.map((armKey) => {
              const arm = report.full_sample_2x2[armKey];
              if (!arm) return null;
              const meta = ARM_LABELS[armKey];
              const isBest = report.promotion.best_candidate_arm === armKey;
              const ret50 = arm.cost_sensitivity?.["50bps_return_pct"];
              return (
                <tr key={armKey} className={isBest ? "bg-amber-400/[0.04]" : undefined}>
                  <td className="py-2.5 pr-3">
                    <div className="font-semibold text-white">
                      {meta.title}
                      {isBest && <span className="ml-2 text-[10px] font-bold uppercase text-amber-300">Leading</span>}
                    </div>
                    <div className="text-[11px] text-white/45">{meta.subtitle}</div>
                  </td>
                  <td className="py-2.5 px-2 text-right text-white/80">
                    {arm.completed_trades ?? arm.portfolio_trades}
                    {arm.right_censored_trades > 0 && (
                      <span className="ml-1 text-[10px] text-white/40">(+{arm.right_censored_trades} open)</span>
                    )}
                  </td>
                  <td className={`py-2.5 px-2 text-right font-semibold ${arm.portfolio_return_pct >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                    {arm.portfolio_return_pct >= 0 ? "+" : ""}{arm.portfolio_return_pct.toFixed(2)}%
                  </td>
                  <td className={`py-2.5 px-2 text-right ${(ret50 ?? 0) >= 0 ? "text-emerald-200/80" : "text-rose-200/80"}`}>
                    {ret50 !== undefined ? `${ret50 >= 0 ? "+" : ""}${ret50.toFixed(2)}%` : "—"}
                  </td>
                  <td className="py-2.5 px-2 text-right text-white/80">{arm.max_drawdown_pct.toFixed(2)}%</td>
                  <td className="py-2.5 px-2 text-right text-white/80">{arm.win_rate_pct.toFixed(1)}%</td>
                  <td className="py-2.5 px-2 text-right font-medium text-white">{arm.profit_factor.toFixed(2)}</td>
                  <td className="py-2.5 pl-2 text-right text-white/60">{arm.avg_exposure_pct.toFixed(1)}%</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-5 border-t border-white/10 pt-4">
        <p className="text-xs font-semibold uppercase tracking-wider text-white/60">
          When to switch to revised strategy (all {report.promotion.gates_total} OOS gates must pass)
        </p>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {report.promotion.gates.map((gate) => (
            <div
              key={gate.id}
              className={`rounded-lg border p-3 text-xs ${
                gate.passed
                  ? "border-emerald-400/25 bg-emerald-500/[0.06]"
                  : "border-white/10 bg-black/25"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-white/85">{gate.label}</span>
                <span className={gate.passed ? "font-bold text-emerald-300" : "font-semibold text-amber-300"}>
                  {gate.passed ? "PASS" : "WAIT"}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-white/50">
                Current: <span className="text-white/80">{String(gate.current)}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
