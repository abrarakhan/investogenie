"use client";

import { createContext, useContext, type ReactNode } from "react";
import TradingViewChartModal, {
  useTradingViewChart,
  type ChartGestureProps,
  type ChartSymbol,
} from "@/components/charts/TradingViewChartModal";

interface ChartContextValue {
  openChart: (symbol: ChartSymbol) => void;
  bindChartGesture: (symbol: ChartSymbol) => ChartGestureProps;
}

const ChartContext = createContext<ChartContextValue | null>(null);

export function TopPicksChartProvider({ children }: { children: ReactNode }) {
  const { chart, openChart, closeChart, bindChartGesture } = useTradingViewChart();
  return (
    <ChartContext.Provider value={{ openChart, bindChartGesture }}>
      {children}
      <TradingViewChartModal chart={chart} onClose={closeChart} />
    </ChartContext.Provider>
  );
}

export function TopPicksChartCard({
  symbol,
  className,
  children,
}: {
  symbol: ChartSymbol;
  className?: string;
  children: ReactNode;
}) {
  const ctx = useContext(ChartContext);
  const gesture = ctx ? ctx.bindChartGesture(symbol) : {};
  return (
    <article
      {...gesture}
      className={`select-none [-webkit-touch-callout:none] touch-pan-y ${className ?? ""}`}
    >
      {children}
    </article>
  );
}

export function TopPicksChartRow({
  symbol,
  className,
  children,
}: {
  symbol: ChartSymbol;
  className?: string;
  children: ReactNode;
}) {
  const ctx = useContext(ChartContext);
  const gesture = ctx ? ctx.bindChartGesture(symbol) : {};
  return (
    <tr
      {...gesture}
      className={`select-none [-webkit-touch-callout:none] touch-pan-y cursor-pointer hover:bg-white/[0.03] ${className ?? ""}`}
    >
      {children}
    </tr>
  );
}

export function TopPicksChartButton({
  symbol,
  className,
}: {
  symbol: ChartSymbol;
  className?: string;
}) {
  const ctx = useContext(ChartContext);
  if (!ctx) return null;
  return (
    <button
      type="button"
      onClick={() => ctx.openChart(symbol)}
      className={className ?? "rounded-md border border-cyan-400/30 bg-cyan-400/10 px-2 py-0.5 text-[10px] font-semibold text-cyan-200 hover:bg-cyan-400/20"}
    >
      Chart
    </button>
  );
}
