import "server-only";
import { getTacticalRadar } from "@/lib/tacticalRadar";
import { getMomentumRotationSleeve } from "@/lib/momentumRotation";
import { getStrongSwingCandidates } from "@/features/strong-swing/service";
import { getUserSwingSettings } from "@/lib/settings";
import { getCappedEntries, type CappedEntry } from "@/lib/cappedEntry";
import type { MarketId } from "@/lib/types";

export type TopPickCategory =
  | "UPTREND_SNAPBACK"
  | "COILED_PULLBACK"
  | "EARLY_STRONG_SWING"
  | "CORE_LEADER";

export function topPickQuoteTime(pick: TopPickItem, market: MarketId): string | null {
  const quoteAt = pick.cappedEntry?.quoteAt;
  if (pick.cappedEntry?.ask == null || !quoteAt) return null;
  const timestamp = new Date(quoteAt);
  if (!Number.isFinite(timestamp.getTime())) return null;
  return new Intl.DateTimeFormat(market === "IN" ? "en-IN" : "en-US", {
    timeZone: market === "IN" ? "Asia/Kolkata" : "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  }).format(timestamp);
}

export interface TopPickItem {
  assetId: string;
  ticker: string;
  name: string;
  exchange: string;
  sector: string | null;
  category: TopPickCategory;
  categoryLabel: string;
  badgeTone: "emerald" | "gold" | "cyan" | "amber";
  score: number;
  price: number;
  changePct: number | null;
  entryPrice: number | null;
  cappedEntry?: CappedEntry;
  stopLoss: number | null;
  stopRiskPct: number | null;
  targetPrice: number | null;
  exitRule: string;
  holdingHorizon: string;
  headline: string;
  whyPicked: string[];
  riskWatch: string;
  metrics: {
    return5d: number | null;
    return20d: number | null;
    distanceSma20Pct: number | null;
    distanceSma200Pct: number | null;
    volumeRatio: number | null;
  };
}

export interface TopPicksResult {
  market: MarketId;
  generatedAt: string;
  marketStatus: {
    tone: "GOOD" | "CHOPPY" | "CASH";
    label: string;
    headline: string;
    guidance: string;
    benchmarkTicker: string;
    benchmarkPrice: number | null;
    benchmarkSma50: number | null;
    breadthPct: number | null;
  };
  picks: TopPickItem[];
  counts: {
    snapbacks: number;
    coiledPullbacks: number;
    strongSwing: number;
    coreLeaders: number;
  };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

const TOP_PICKS_CACHE_TTL_MS = 60_000;
const topPicksCache = new Map<string, { at: number; data: TopPicksResult }>();
const topPicksInflight = new Map<string, Promise<TopPicksResult>>();

export async function getTopPicks(market: MarketId, userId: string): Promise<TopPicksResult> {
  const key = `${userId}:${market}`;
  const cached = topPicksCache.get(key);
  if (cached && Date.now() - cached.at < TOP_PICKS_CACHE_TTL_MS) {
    return cached.data;
  }
  const existing = topPicksInflight.get(key);
  if (existing) return existing;
  const pending = computeTopPicks(market, userId)
    .then((data) => {
      topPicksCache.set(key, { at: Date.now(), data });
      return data;
    })
    .finally(() => {
      topPicksInflight.delete(key);
    });
  topPicksInflight.set(key, pending);
  return pending;
}

async function computeTopPicks(market: MarketId, userId: string): Promise<TopPicksResult> {
  const settings = await getUserSwingSettings(userId);
  const [tactical, rotation, strongCandidates] = await Promise.all([
    getTacticalRadar(market, userId, 10).catch(() => null),
    getMomentumRotationSleeve(market).catch(() => null),
    getStrongSwingCandidates(market, settings).catch(() => []),
  ]);

  const benchTicker = rotation?.benchmarkTicker ?? tactical?.context.benchmarkTicker ?? (market === "IN" ? "NIFTY" : "SPY");
  const benchPrice = rotation?.benchmarkClose ?? tactical?.context.benchmarkPrice ?? null;
  const benchSma50 = rotation?.benchmarkSma50 ?? null;
  const breadthPct = tactical?.context.breadthPct ?? null;
  const benchAbove50 = rotation ? rotation.regime === "DEPLOY_TOP_5" : (tactical?.context.benchmarkAboveSma50 ?? null);

  let tone: "GOOD" | "CHOPPY" | "CASH" = "CHOPPY";
  let label = "Choppy Market · Selective Dips";
  let headline = "Market is rotating sideways — dip & coiled-base setups are favored over breakouts.";
  let guidance = "Focus on Uptrend Snapbacks and Coiled Pullbacks near SMA20. Avoid chasing stocks that already jumped >5% in the last few days.";

  if (benchAbove50 === false || tactical?.context.regime === "DEFENSIVE") {
    tone = "CASH";
    label = "Defensive · Protect Cash";
    headline = `${benchTicker} is below its 50-day average — capital protection comes first.`;
    guidance = "Pause new breakouts and Core Rotation entries until the index reclaims its 50-day average. Pullbacks remain visible for a reclaim within the maximum entry.";
  } else if (benchAbove50 === true && breadthPct !== null && breadthPct >= 52) {
    tone = "GOOD";
    label = "Market Healthy · Normal Mode";
    headline = `${benchTicker} is above its 50-day average with supportive market breadth.`;
    guidance = "Review pullback reclaims and fresh breakouts inside the entry zone.";
  }

  const snapbackPicks: TopPickItem[] = [];
  for (const item of (tactical?.buckets.OVERSOLD_SNAPBACK ?? []).slice(0, 4)) {
    const why: string[] = [];
    if (item.distanceSma200Pct !== null && item.distanceSma200Pct > 0) {
      why.push(`Strong long-term uptrend: trading +${item.distanceSma200Pct.toFixed(1)}% above its 200-day average, so this is a healthy dip, not a falling knife.`);
    }
    if (item.return5d !== null && item.return5d < 0) {
      why.push(`Short-term washout gives a better entry: pulled back ${item.return5d.toFixed(1)}% over the last 5 sessions instead of forcing you to chase a high.`);
    } else {
      why.push(`Short-term selling pressure (RSI ${item.rsi14 ?? "--"}) has cooled the stock down into a potential bounce setup.`);
    }
    why.push(`Simple, fast exit plan: exit as soon as a day closes above the previous day's high (or after 7 sessions max).`);
    snapbackPicks.push({
      assetId: item.assetId,
      ticker: item.ticker,
      name: item.name,
      exchange: item.exchange,
      sector: item.sector,
      category: "UPTREND_SNAPBACK",
      categoryLabel: "Uptrend Dip Snapback",
      badgeTone: "emerald",
      score: item.score,
      price: item.price,
      changePct: item.changePct,
      entryPrice: item.referenceEntry,
      stopLoss: item.invalidationStop,
      stopRiskPct: item.riskPct,
      targetPrice: item.targetZone,
      exitRule: "Close above prior day's high (or target zone)",
      holdingHorizon: "2–7 trading days",
      headline: "Strong uptrend stock on a short-term dip — buying weakness instead of chasing strength.",
      whyPicked: why,
      riskWatch: `Hard invalidation below ${item.invalidationStop.toFixed(2)} (-${item.riskPct.toFixed(1)}% planned risk).`,
      metrics: {
        return5d: item.return5d,
        return20d: item.return20d,
        distanceSma20Pct: item.distanceSma20Pct,
        distanceSma200Pct: item.distanceSma200Pct,
        volumeRatio: item.volumeRatio,
      },
    });
  }

  const coiledPicks: TopPickItem[] = [];
  for (const item of (tactical?.buckets.MID_TREND_PULLBACK ?? []).slice(0, 4)) {
    const why: string[] = [
      `Quiet and unextended: sitting ${item.distanceSma20Pct !== null ? `${item.distanceSma20Pct >= 0 ? "+" : ""}${item.distanceSma20Pct.toFixed(1)}%` : "right"} near its 20-day average${item.return5d !== null ? ` with only ${item.return5d >= 0 ? "+" : ""}${item.return5d.toFixed(1)}% move over 5 days` : ""} — caught before any retail spike.`,
      `Clean uptrend alignment: trading above its 20, 50, and 200-day averages${item.return20d !== null ? ` (+${item.return20d.toFixed(1)}% over the past month)` : ""}.`,
      `Tight risk-reward: clear protective stop ${item.riskPct.toFixed(1)}% away gives room for a steady swing move without overpaying.`,
    ];
    coiledPicks.push({
      assetId: item.assetId,
      ticker: item.ticker,
      name: item.name,
      exchange: item.exchange,
      sector: item.sector,
      category: "COILED_PULLBACK",
      categoryLabel: "Coiled Stage-2 Base",
      badgeTone: "cyan",
      score: item.score,
      price: item.price,
      changePct: item.changePct,
      entryPrice: item.referenceEntry,
      stopLoss: item.invalidationStop,
      stopRiskPct: item.riskPct,
      targetPrice: item.targetZone,
      exitRule: `Target zone ${item.targetZone.toFixed(2)} or trail stop once in profit`,
      holdingHorizon: "5–12 trading days",
      headline: "Uptrend leader resting tightly near its 20-day average — early entry before a breakout.",
      whyPicked: why,
      riskWatch: `Invalidates if price breaks below ${item.invalidationStop.toFixed(2)} (-${item.riskPct.toFixed(1)}%).`,
      metrics: {
        return5d: item.return5d,
        return20d: item.return20d,
        distanceSma20Pct: item.distanceSma20Pct,
        distanceSma200Pct: item.distanceSma200Pct,
        volumeRatio: item.volumeRatio,
      },
    });
  }

  const strongPicks: TopPickItem[] = [];
  if (strongCandidates.length) {
    for (const c of strongCandidates) {
      if (c.status !== "EXECUTION_READY" && c.status !== "WAIT_FOR_ENTRY") continue;
      const ret5 = typeof c.fiveDayReturnPct === "number" ? c.fiveDayReturnPct : null;
      const dist20 = typeof c.distanceAboveSma20Pct === "number" ? c.distanceAboveSma20Pct : null;
      // Strict anti-chasing filter: never highlight already-extended stocks
      if ((ret5 !== null && ret5 > 10) || (dist20 !== null && dist20 > 6)) continue;
      const entry = c.strongEntry ?? c.confirmationEntry;
      const stop = c.strongStop;
      const target = c.strongTarget;
      const riskPct = entry > 0 && stop > 0 ? r2(((entry - stop) / entry) * 100) : null;
      const isReady = c.status === "EXECUTION_READY";
      strongPicks.push({
        assetId: c.assetId,
        ticker: c.ticker,
        name: c.ticker,
        exchange: c.exchange,
        sector: null,
        category: "EARLY_STRONG_SWING",
        categoryLabel: isReady ? "Fresh Strong Swing" : "Early Strong Swing Watch",
        badgeTone: "gold",
        score: c.strengthScore,
        price: c.latestClose,
        changePct: null,
        entryPrice: entry,
        stopLoss: stop,
        stopRiskPct: riskPct,
        targetPrice: target,
        exitRule: `Target ${target.toFixed(2)} · Stop ${stop.toFixed(2)}`,
        holdingHorizon: `${c.strongExpectedDays || 10} trading days`,
        headline: isReady
          ? "Passed all Strong Swing gates while still close to its base — not overextended."
          : "Coiling near its Strong Swing trigger — watch for clean confirmation.",
        whyPicked: [
          `Passed strict anti-chasing check: only ${dist20 !== null ? `+${dist20.toFixed(1)}%` : "<6%"} above its 20-day average${ret5 !== null ? ` and ${ret5 >= 0 ? "+" : ""}${ret5.toFixed(1)}% over 5 days` : ""}.`,
          `Confirmed institutional structure: above rising 50 & 200-day averages with positive relative strength vs ${benchTicker}.`,
          `Pre-calculated plan: entry ${entry.toFixed(2)}, stop ${stop.toFixed(2)}${riskPct !== null ? ` (-${riskPct.toFixed(1)}%)` : ""}, target ${target.toFixed(2)}.`,
        ],
        riskWatch: `Exit if price closes below stop ${stop.toFixed(2)}.`,
        metrics: {
          return5d: ret5,
          return20d: null,
          distanceSma20Pct: dist20,
          distanceSma200Pct: null,
          volumeRatio: typeof c.volumeRatio === "number" ? c.volumeRatio : null,
        },
      });
    }
  }

  const corePicks: TopPickItem[] = [];
  if (rotation && rotation.regime === "DEPLOY_TOP_5") {
    for (const p of rotation.picks.slice(0, 3)) {
      corePicks.push({
        assetId: p.assetId,
        ticker: p.ticker,
        name: p.name,
        exchange: p.exchange,
        sector: p.sector,
        category: "CORE_LEADER",
        categoryLabel: "Core Bi-Weekly Leader",
        badgeTone: "amber",
        score: Math.min(95, Math.round(65 + p.riskAdjScore * 2)),
        price: p.price,
        changePct: null,
        entryPrice: null,
        stopLoss: null,
        stopRiskPct: null,
        targetPrice: null,
        exitRule: "Review every 10 trading sessions (or exit to cash if index < 50DMA)",
        holdingHorizon: "Bi-weekly rotation",
        headline: "Top-5 liquid leader with smooth gains and low volatility — a candidate for periodic rotation.",
        whyPicked: [
          `Smooth, steady trend: gained +${p.return60dPct.toFixed(1)}% over the last 60 sessions with low daily swings (${p.volatility20dPct.toFixed(2)}% daily volatility).`,
          `Not chasing a spike: trading +${p.distanceSma20Pct.toFixed(1)}% from its 20-day average (well within the 15% safety cap).`,
          `Low maintenance: equal-weight (${p.targetWeightPct.toFixed(0)}% of core sleeve), reviewed once every 2 weeks while ${benchTicker} stays above its 50-day average.`,
        ],
        riskWatch: `Rotation becomes watch-only if ${benchTicker} drops below its 50-day average (${benchSma50?.toFixed(2) ?? "--"}).`,
        metrics: {
          return5d: null,
          return20d: null,
          distanceSma20Pct: p.distanceSma20Pct,
          distanceSma200Pct: null,
          volumeRatio: null,
        },
      });
    }
  }

  const pools = [coiledPicks, snapbackPicks, strongPicks, corePicks];
  const scan = market === "IN" ? pools.flat().filter((pick) => pick.category !== "CORE_LEADER") : [];
  const levels = scan.length
    ? await getCappedEntries(market, scan.map((pick) => ({
      assetId: pick.assetId,
      mode: pick.category === "EARLY_STRONG_SWING" ? "breakout" : "pullback",
      trigger: pick.entryPrice,
      stop: pick.stopLoss,
      setupReady: pick.category !== "EARLY_STRONG_SWING"
        || (pick.categoryLabel === "Fresh Strong Swing" && tactical?.context.regime !== "DEFENSIVE"),
    }))).catch((error) => {
      console.error("[top-picks] entry verification failed:", error);
      return [];
    })
    : [];
  for (const [index, pick] of scan.entries()) {
    const level = levels[index];
    if (!level) continue;
    const origReasons = pick.whyPicked;
    pick.cappedEntry = level;
    pick.entryPrice = level.trigger ?? pick.entryPrice;
    pick.stopLoss = level.stop ?? pick.stopLoss;
    pick.targetPrice = level.resistance ?? pick.targetPrice;
    pick.stopRiskPct = pick.entryPrice !== null && pick.stopLoss !== null && pick.entryPrice > 0
      ? r2(((pick.entryPrice - pick.stopLoss) / pick.entryPrice) * 100)
      : null;
    pick.exitRule = level.resistance !== null
      ? `Review at resistance ${level.resistance.toFixed(2)} or stop ${pick.stopLoss?.toFixed(2) ?? "—"}`
      : "Review at resistance or structural invalidation";
    pick.riskWatch = pick.stopLoss !== null
      ? `Invalidates below ${pick.stopLoss.toFixed(2)}${pick.stopRiskPct !== null ? ` (-${pick.stopRiskPct.toFixed(1)}% from trigger)` : ""}. Recheck the latest verified ask against the maximum entry.`
      : "Refresh Top Picks to check the latest verified ask against the maximum entry.";
    const capNote = level.maximumEntry !== null
      ? `Price cap guard: maximum entry ${level.maximumEntry.toFixed(2)} against overhead resistance ${level.resistance?.toFixed(2) ?? "—"} (after 0.30% est. round-trip costs for 2:1 reward:risk).`
      : "No nearby overhead resistance peak in the last 65 sessions — stays watch-only until a capped zone forms.";
    pick.whyPicked = [...origReasons, capNote];
    pick.headline = level.state === "Entry zone"
      ? `Verified ask was inside the capped entry zone (max ${level.maximumEntry?.toFixed(2) ?? "—"}) at the displayed time.`
      : level.state === "Extended · wait for retest"
        ? `Above the maximum entry (${level.maximumEntry?.toFixed(2) ?? "—"}) — wait for a pullback/retest instead of chasing.`
        : pick.headline;
  }
  const picks: TopPickItem[] = [];
  const seen = new Set<string>();
  const ordered = pools.flatMap((pool) => pool.filter((p) => p.cappedEntry?.state === "Entry zone"))
    .concat(pools.flatMap((pool) => pool.filter((p) => p.cappedEntry?.state !== "Entry zone").slice(0, 2)));
  for (const pick of ordered) {
    if (seen.has(pick.ticker)) continue;
    seen.add(pick.ticker);
    picks.push(pick);
    if (picks.length === 6) break;
  }

  return {
    market,
    generatedAt: new Date().toISOString(),
    marketStatus: {
      tone,
      label,
      headline,
      guidance,
      benchmarkTicker: benchTicker,
      benchmarkPrice: benchPrice,
      benchmarkSma50: benchSma50,
      breadthPct,
    },
    picks,
    counts: {
      snapbacks: snapbackPicks.length,
      coiledPullbacks: coiledPicks.length,
      strongSwing: strongPicks.length,
      coreLeaders: corePicks.length,
    },
  };
}
