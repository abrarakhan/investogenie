import { getCappedEntries, type CappedEntry } from "@/lib/cappedEntry";
import { workerQuery } from "@/lib/db";
import { getMomentumBothCandidates, type MomentumBothResult } from "@/features/momentum/service";
import { getUserSwingSettings, type SwingSettings } from "@/lib/settings";
import { getStrongSwingCandidates, type StrongSwingCandidate } from "@/features/strong-swing/service";
import { getSwingTradeLedger, type SwingLedgerTrade } from "@/lib/swingTradeLedger";
import { advanceRecoveryAlertState, buildRecoveryTransitionAlerts, type RecoveryAlertCandidate } from "@/lib/tradeRecoveryAlerts";
import { markLiveMarketTargets } from "@/lib/liveMarketTargets";
import { buildTradeRiskWatch } from "@/lib/tradeRiskWatch";
import { isMarketOpenNow, zonedMarketClock } from "@/lib/market-calendar.mjs";
import { getMobileAlertPreferences, type MobileAlertPreferences } from "@/lib/mobileAlertPreferences";
import { getTrendContinuationCandidates, type TrendContinuationCandidate } from "@/features/trend-continuation/service";
import { getTacticalRadar } from "@/lib/tacticalRadar";
import { getMomentumRotationSleeve, type MomentumRotationSleeve } from "@/lib/momentumRotation";
import { TACTICAL_BUCKET_META, type TacticalBucketKey, type TacticalRadarResult } from "@/lib/tacticalRadarTypes";
import {
  seedMomentumBoth,
  seedStrongSwing,
  seedTrendContinuation,
  swingSettingsKey,
} from "@/lib/displayScanCache";

export function tradeAlertSignature(trade: SwingLedgerTrade): string | null {
  if (trade.status !== "OPEN" || trade.risk.recommendation === "STAY") return null;
  // Reasons contain live percentages and explanatory copy. They can change on
  // every quote without changing the action the user should take, so they must
  // never be part of notification identity.
  return [trade.id, trade.risk.recommendation, trade.risk.state, trade.progress.state].join("|");
}

export function shouldSendTradeAlert(previousSignature: string | null, nextSignature: string): boolean {
  return previousSignature !== nextSignature;
}

interface PushTokenRow { id: string; user_id: string; expo_push_token: string }
interface AlertStateRow { last_signature: string }
interface CandidateAlertStateRow { was_ready: boolean; last_status: string; last_sent_at: string | null }
type CandidateEngine =
  | "STRONG_SWING"
  | "MOMENTUM_IGNITION"
  | "MOMENTUM_IGNITION_V2"
  | "TREND_CONTINUATION"
  | "TACTICAL_RADAR";
interface CandidateSignal {
  assetId: string;
  ticker: string;
  engine: CandidateEngine;
  status: string;
  ready: boolean;
  earlyWatch?: boolean;
  midway?: boolean;
  quoteAsOf: string | null;
  maximumEntry?: number;
  cappedEntry?: CappedEntry;
  execution?: {
    price: number | null; quoteAt: string | null;
    entry: number | null; stop: number | null; target: number | null;
  };
}

export function candidateAlertAllowed(
  preferences: MobileAlertPreferences,
  candidate: { midway?: boolean; engine?: CandidateEngine },
  marketOpen: boolean,
): boolean {
  if (preferences.quietHoursEnabled && !marketOpen) return false;
  if (candidate.engine === "TACTICAL_RADAR") return preferences.tacticalRadarNew;
  if (candidate.midway) return preferences.midwaySetups;
  if (!preferences.executionReady) return false;
  if (candidate.engine === "STRONG_SWING") return preferences.strongSwingReady;
  if (candidate.engine === "MOMENTUM_IGNITION" || candidate.engine === "MOMENTUM_IGNITION_V2") {
    return preferences.momentumV2Ready;
  }
  if (candidate.engine === "TREND_CONTINUATION") return preferences.trendContinuationReady;
  return true;
}

export function tradeAlertAllowed(preferences: MobileAlertPreferences): boolean {
  return preferences.ledgerRiskAlerts;
}

export function newsAlertAllowed(preferences: MobileAlertPreferences, marketOpen: boolean): boolean {
  if (!preferences.newsHighImpact) return false;
  if (preferences.quietHoursEnabled && !marketOpen) return false;
  return true;
}

function mobileScreenForEngine(
  engine: CandidateEngine,
): "strong-swing" | "momentum-v2" | "trend-continuation" | "tactical-radar" {
  if (engine === "TACTICAL_RADAR") return "tactical-radar";
  if (engine === "TREND_CONTINUATION") return "trend-continuation";
  if (engine === "MOMENTUM_IGNITION_V2") return "momentum-v2";
  return "strong-swing";
}

function candidateAlertDestination(market: "IN" | "US", engine: CandidateEngine) {
  if (engine === "TACTICAL_RADAR") {
    return `/terminal/${market.toLowerCase()}/tactical-radar`;
  }
  const section = engine === "STRONG_SWING" ? "strong-swing"
    : engine === "MOMENTUM_IGNITION" ? "momentum-ignition"
    : engine === "MOMENTUM_IGNITION_V2" ? "momentum-ignition-v2" : "trend-continuation";
  return `/terminal/${market.toLowerCase()}/strong-swing#${section}`;
}

async function sendExpoMessages(tokens: PushTokenRow[], message: {
  title: string;
  body: string;
  screen: "ledger" | "strong-swing" | "momentum-v2" | "trend-continuation" | "tactical-radar" | "news-swing" | "top-picks";
  market?: "IN" | "US";
}) {
  if (!tokens.length) return [];
  // Financial details never leave InvestoGenie. The authenticated app fetches them after opening.
  const response = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(tokens.map((token) => ({
      to: token.expo_push_token,
      sound: "default",
      priority: "high",
      title: message.title,
      body: message.body,
      data: { screen: message.screen, market: message.market },
    }))),
  });
  const payload = await response.json().catch(() => ({})) as {
    data?: Array<{ status: string; details?: { error?: string } }>;
  };
  if (!response.ok) throw new Error(`Expo push service failed (${response.status})`);
  return payload.data ?? [];
}

async function recordDisabledTokens(tokens: PushTokenRow[], receipts: Array<{ status: string; details?: { error?: string } }>) {
  let sentCount = 0;
  let failedCount = 0;
  for (let index = 0; index < receipts.length; index += 1) {
    const receipt = receipts[index];
    if (receipt?.status === "ok") sentCount += 1;
    else {
      failedCount += 1;
      if (receipt?.details?.error === "DeviceNotRegistered") {
        await workerQuery(`update public.mobile_push_tokens set enabled=false,updated_at=now() where id=$1`, [tokens[index].id]);
      }
    }
  }
  return { sentCount, failedCount };
}

export function coreRotationTransitionAlert(
  market: "IN" | "US",
  rotation: Pick<MomentumRotationSleeve, "regime" | "benchmarkTicker" | "benchmarkClose" | "benchmarkSma50" | "picks">,
  previousRegime: string | null,
): { signature: string; title: string; body: string; pushTitle: string; pushBody: string; route: string } | null {
  if (rotation.regime === "UNVERIFIED") return null;
  if (previousRegime === null) return null; // seed silently on first run instead of spamming
  if (previousRegime === rotation.regime) return null;
  const route = `/terminal/${market.toLowerCase()}/top-picks`;
  const benchNote = rotation.benchmarkClose !== null && rotation.benchmarkSma50 !== null
    ? ` (${rotation.benchmarkTicker} ${rotation.benchmarkClose.toFixed(2)} vs 50DMA ${rotation.benchmarkSma50.toFixed(2)})`
    : "";
  if (rotation.regime === "CASH_SHIELD") {
    return {
      signature: `CORE_ROTATION_REGIME|${market}|CASH_SHIELD`,
      title: `InvestoGenie: Core Rotation · CASH SHIELD (${market})`,
      body: `Benchmark dropped below 50DMA${benchNote}. Core Top 5 rotation moved to Cash Shield.`.slice(0, 220),
      pushTitle: `InvestoGenie: Core Rotation · Cash Shield`,
      pushBody: `Market benchmark dropped below its 50-day average. Open Top Picks to review the Core Rotation sleeve.`,
      route,
    };
  }
  const names = rotation.picks.slice(0, 5).map((p) => p.ticker).join(", ");
  return {
    signature: `CORE_ROTATION_REGIME|${market}|DEPLOY_TOP_5`,
    title: `InvestoGenie: Core Rotation · DEPLOY TOP 5 (${market})`,
    body: `Benchmark reclaimed 50DMA${benchNote}. Active Top 5: ${names || "see Top Picks"}.`.slice(0, 220),
    pushTitle: `InvestoGenie: Core Rotation · Active`,
    pushBody: `Market benchmark reclaimed its 50-day average. Open Top Picks to review the active Top 5 leaders.`,
    route,
  };
}

interface AlertRunCache {
  strong: Map<string, Promise<StrongSwingCandidate[]>>;
  momentum: Map<string, Promise<MomentumBothResult>>;
  trend: Map<string, Promise<TrendContinuationCandidate[]>>;
  tactical: Map<string, Promise<TacticalRadarResult | null>>;
  rotation: Map<string, Promise<MomentumRotationSleeve | null>>;
}

function createAlertRunCache(): AlertRunCache {
  return { strong: new Map(), momentum: new Map(), trend: new Map(), tactical: new Map(), rotation: new Map() };
}

function cachedByKey<T>(map: Map<string, Promise<T>>, key: string, compute: () => Promise<T>): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const pending = compute();
  map.set(key, pending);
  return pending;
}

async function candidateSignals(
  market: "IN" | "US",
  userId: string,
  runCache?: AlertRunCache,
): Promise<CandidateSignal[]> {
  const settings: SwingSettings = await getUserSwingSettings(userId);
  const sKey = `${market}:${swingSettingsKey(settings)}`;
  const computeStrong = async () => {
    const value = await getStrongSwingCandidates(market, settings);
    seedStrongSwing(market, settings, value);
    return value;
  };
  const computeMomentum = async () => {
    const value = await getMomentumBothCandidates(market, settings);
    seedMomentumBoth(market, settings, value);
    return value;
  };
  const computeTrend = async () => {
    if (market !== "IN") return [] as TrendContinuationCandidate[];
    const value = await getTrendContinuationCandidates(market);
    seedTrendContinuation(market, value);
    return value;
  };
  const computeTactical = async (): Promise<TacticalRadarResult | null> => {
    try {
      return await getTacticalRadar(market, userId, market === "IN" ? 10 : 15);
    } catch (error) {
      console.error("[mobile-alerts] tactical radar fetch failed:", error);
      return null;
    }
  };
  const [strong, momentumBoth, continuation, tactical] = await Promise.all([
    runCache ? cachedByKey(runCache.strong, sKey, computeStrong) : computeStrong(),
    runCache ? cachedByKey(runCache.momentum, sKey, computeMomentum) : computeMomentum(),
    runCache ? cachedByKey(runCache.trend, market, computeTrend) : computeTrend(),
    runCache ? cachedByKey(runCache.tactical, `${userId}:${market}`, computeTactical) : computeTactical(),
  ]);
  const { legacy, v2 } = momentumBoth;
  const tacticalSignals: CandidateSignal[] = [];
  if (tactical) {
    const seenTactical = new Set<string>();
    const bucketOrder: TacticalBucketKey[] = market === "IN"
      ? ["MID_TREND_PULLBACK", "OVERSOLD_SNAPBACK"]
      : ["NEAR_TRIGGER", tactical.context.favoredBucket, "MID_TREND_PULLBACK", "OVERSOLD_SNAPBACK"];
    for (const bucket of bucketOrder) {
      for (const item of (tactical.buckets[bucket] ?? []).slice(0, market === "IN" ? 4 : undefined)) {
        if (seenTactical.has(item.assetId)) continue;
        seenTactical.add(item.assetId);
        tacticalSignals.push({
          assetId: item.assetId,
          ticker: item.ticker,
          engine: "TACTICAL_RADAR",
          status: item.bucket,
          ready: true,
          quoteAsOf: tactical.generatedAt,
        });
      }
    }
  }
  const signals: CandidateSignal[] = [
    ...strong.map((candidate) => ({
      assetId: candidate.assetId, ticker: candidate.ticker, engine: "STRONG_SWING" as const,
      status: candidate.status, ready: candidate.status === "EXECUTION_READY", quoteAsOf: candidate.asOf,
    })),
    ...legacy.candidates.map((candidate) => ({
      assetId: candidate.assetId, ticker: candidate.ticker, engine: "MOMENTUM_IGNITION" as const,
      status: candidate.status, ready: candidate.status === "ENTRY_READY", quoteAsOf: candidate.quoteUpdatedAt,
    })),
    ...v2.candidates.map((candidate) => ({
      assetId: candidate.assetId, ticker: candidate.ticker, engine: "MOMENTUM_IGNITION_V2" as const,
      status: candidate.status, ready: candidate.status === "MOMENTUM_READY", quoteAsOf: candidate.quoteUpdatedAt,
      execution: candidate.liveDataVerified ? {
        price: candidate.currentPrice, quoteAt: candidate.quoteUpdatedAt,
        entry: candidate.projectedEntry, stop: candidate.projectedStop, target: candidate.projectedTarget,
      } : undefined,
    })),
    ...continuation.map((candidate) => ({
      assetId: candidate.assetId, ticker: candidate.ticker, engine: "TREND_CONTINUATION" as const,
      status: candidate.status, ready: candidate.executionEligible,
      earlyWatch: candidate.metrics.developing_staircase === true
        && candidate.metrics.execution_data_verified === true,
      midway: typeof candidate.metrics.setup_variant === "string",
      quoteAsOf: candidate.computedAt,
      execution: {
        price: candidate.currentPrice, quoteAt: candidate.executionQuoteUpdatedAt ?? null,
        entry: candidate.entry, stop: candidate.stop, target: candidate.target,
      },
    })),
    ...tacticalSignals,
  ];
  if (market === "IN") {
    const cappedSignals = signals.filter((candidate) =>
      candidate.engine === "STRONG_SWING" || candidate.engine === "TACTICAL_RADAR");
    const strongByAsset = new Map(strong.map((candidate) => [candidate.assetId, candidate]));
    const entryChecks = await getCappedEntries(market, cappedSignals.filter((candidate) => candidate.ready)
      .map((candidate) => ({
        assetId: candidate.assetId,
        mode: candidate.engine === "TACTICAL_RADAR" ? "pullback" : "breakout",
        trigger: strongByAsset.get(candidate.assetId)?.strongEntry,
        stop: strongByAsset.get(candidate.assetId)?.strongStop,
      }))).catch((error) => {
        console.error("[mobile-alerts] capped entry verification failed:", error);
        return [];
      });
    let index = 0;
    for (const candidate of cappedSignals) {
      if (!candidate.ready) continue;
      const check = entryChecks[index++];
      candidate.ready = check?.state === "Entry zone"
        && (candidate.engine !== "STRONG_SWING" || tactical?.context.regime !== "DEFENSIVE");
      if (candidate.ready && check.maximumEntry !== null) {
        candidate.maximumEntry = check.maximumEntry;
        candidate.cappedEntry = check;
      }
    }
    signals.sort((a, b) => Number(b.engine === "TACTICAL_RADAR") - Number(a.engine === "TACTICAL_RADAR"));
  }
  await markLiveMarketTargets(signals.map((candidate) => candidate.assetId), "strong_swing");
  return signals;
}

async function dispatchCandidateAlerts(
  userId: string,
  tokens: PushTokenRow[],
  market: "IN" | "US",
  runCache: AlertRunCache,
  preferences: MobileAlertPreferences,
) {
  const candidates = await candidateSignals(market, userId, runCache);
  const marketOpen = isMarketOpenNow(market);
  const readyByEngine = new Map<CandidateEngine, string[]>();
  for (const engine of ["STRONG_SWING", "MOMENTUM_IGNITION", "MOMENTUM_IGNITION_V2", "TREND_CONTINUATION", "TACTICAL_RADAR"] as const) {
    readyByEngine.set(engine, candidates.filter((candidate) => candidate.engine === engine && candidate.ready).map((candidate) => candidate.assetId));
    await workerQuery(
      `update public.mobile_candidate_alert_state set was_ready=false,last_seen_at=now()
        where user_id=$1 and market=$2 and engine=$3
          and not (asset_id = any($4::uuid[]))`,
      [userId, market, engine, readyByEngine.get(engine)],
    );
  }
  let alerts = 0;
  let delivered = 0;
  for (const candidate of candidates) {
    const notificationAllowed = candidateAlertAllowed(preferences, candidate, marketOpen);
    const previous = await workerQuery<CandidateAlertStateRow>(
      `select was_ready,last_status,last_sent_at from public.mobile_candidate_alert_state
        where user_id=$1 and market=$2 and engine=$3 and asset_id=$4`,
      [userId, market, candidate.engine, candidate.assetId],
    );
    const newlyReady = candidate.ready && previous[0]?.was_ready !== true;
    const transitioned = candidate.ready && tokens.length > 0
      && (previous[0]?.was_ready !== true || !previous[0]?.last_sent_at);
    const statusChanged = previous[0]?.last_status !== candidate.status
      || previous[0]?.was_ready !== candidate.ready;
    let sentCount = 0;
    let failedCount = 0;
    const engineLabel = candidate.engine === "STRONG_SWING" ? "Strong Swing"
      : candidate.engine === "MOMENTUM_IGNITION" ? "Momentum Ignition"
      : candidate.engine === "MOMENTUM_IGNITION_V2" ? "Momentum Ignition V2"
      : candidate.engine === "TACTICAL_RADAR" ? "Tactical Radar"
      : "Trend Continuation";
    const tacticalBucketLabel = candidate.engine === "TACTICAL_RADAR"
      ? (TACTICAL_BUCKET_META[candidate.status as TacticalBucketKey]?.shortLabel ?? "New setup")
      : null;
    const statusLabel = tacticalBucketLabel
      ?? (candidate.status === "EXECUTION_READY" ? "Execution Ready"
        : candidate.status === "TREND_CONTINUATION_READY" ? "Continuation Ready" : "Momentum Ready");
    const entryCap = candidate.maximumEntry;
    const title = entryCap === undefined ? `InvestoGenie: ${engineLabel} · ${statusLabel}`
      : `InvestoGenie: ${candidate.engine === "TACTICAL_RADAR" ? "Pullback reclaimed" : "Fresh breakout"} · Entry zone`;
    const sym = market === "IN" ? "₹" : "$";
    const cappedAsk = candidate.cappedEntry?.ask;
    const cappedStop = candidate.cappedEntry?.stop;
    const messageBody = entryCap === undefined
      ? `${candidate.ticker} entered ${statusLabel} in ${engineLabel}. Open that section to review it.`
      : `${candidate.ticker} is in the verified entry zone${cappedAsk != null ? ` (ask ${sym}${cappedAsk.toFixed(2)} ≤ cap ${sym}${entryCap.toFixed(2)}${cappedStop != null ? `, stop ${sym}${cappedStop.toFixed(2)}` : ""})` : ` (max entry ${sym}${entryCap.toFixed(2)})`}.`;
    const browserKind = candidate.engine === "TACTICAL_RADAR" ? "TACTICAL_RADAR" : "CANDIDATE_READY";
    let reviewId: string | null = null;
    if (notificationAllowed && (newlyReady || transitioned)) {
      const sessionDate = zonedMarketClock(market).date;
      // Reuse any existing same-day archive row so retries/ticks never insert duplicates
      // (duplicates break 1:1 automatic fill matching in trade_review_links).
      const existingReview = await workerQuery<{ id: string }>(
        `select id::text from public.trade_review_alerts
          where user_id=$1 and market=$2 and asset_id=$3
            and engine=$4 and status=$5 and session_date=$6::date
          order by captured_at asc
          limit 1`,
        [userId, market, candidate.assetId, candidate.engine, candidate.status, sessionDate],
      );
      if (existingReview[0]?.id) {
        reviewId = existingReview[0].id;
      } else {
        const capped = candidate.cappedEntry;
        const evidence = capped ? {
          ...capped.audit, trigger: capped.trigger, maximumEntry: capped.maximumEntry,
          stop: capped.stop, resistance: capped.resistance, decision: capped.state,
        } : {
          trigger: candidate.execution?.entry ?? null,
          stop: candidate.execution?.stop ?? null,
          resistance: candidate.execution?.target ?? null,
          decisionPrice: candidate.execution?.price ?? null,
          decisionQuoteAt: candidate.execution?.quoteAt ?? null,
        };
        const [review] = await workerQuery<{ id: string }>(
          `insert into public.trade_review_alerts (user_id,market,asset_id,engine,status,session_date,evidence)
           select $1,$2,$3,$4,$5,$6,
                  case when $8::boolean then $7::jsonb else jsonb_strip_nulls(jsonb_build_object(
                    'ask',q.best_ask,'bid',q.best_bid,'last',q.price,
                    'quoteAt',q.updated_at,'quoteSource',q.source,
                    'quotePurpose','Broker quote observed when the alert was archived'
                  )) || jsonb_strip_nulls($7::jsonb) end
             from (select 1) seed left join public.latest_quotes q on q.asset_id=$3
           returning id::text`,
          [userId, market, candidate.assetId, candidate.engine, candidate.status,
            sessionDate, JSON.stringify(evidence), Boolean(capped)],
        );
        reviewId = review?.id ?? null;
      }
    }
    if (newlyReady && notificationAllowed) {
      await workerQuery(
        `insert into public.browser_notification_events
           (user_id,market,kind,asset_id,title,body,route,signature,trade_review_alert_id,market_date)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,
           (now() at time zone case when $2='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date)
         on conflict(user_id,signature,market_date) do nothing`,
        [userId, market, browserKind, candidate.assetId, title, messageBody,
          entryCap === undefined ? candidateAlertDestination(market, candidate.engine) : `/terminal/${market.toLowerCase()}/top-picks`, `${candidate.engine}|${candidate.assetId}|${candidate.status}`, reviewId],
      );
    }
    if (candidate.earlyWatch === true && notificationAllowed) {
      await workerQuery(
        `insert into public.browser_notification_events
           (user_id,market,kind,asset_id,title,body,route,signature,market_date)
         values($1,$2,'CANDIDATE_WATCH',$3,$4,$5,$6,$7,
           (now() at time zone case when $2='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date)
         on conflict(user_id,signature,market_date) do nothing`,
        [userId, market, candidate.assetId, "InvestoGenie: Trend Continuation · Staircase developing",
          `${candidate.ticker} is building a two-session continuation staircase. Observation only; wait for confirmation.`,
          candidateAlertDestination(market, candidate.engine),
          `${candidate.engine}|${candidate.assetId}|DEVELOPING_STAIRCASE`],
      );
    }
    if (transitioned && notificationAllowed) {
      const receipts = await sendExpoMessages(tokens, {
        title,
        body: messageBody,
        screen: entryCap === undefined ? mobileScreenForEngine(candidate.engine) : "top-picks", market,
      });
      ({ sentCount, failedCount } = await recordDisabledTokens(tokens, receipts));
      alerts += 1;
      delivered += sentCount;
      await workerQuery(
        `insert into public.mobile_notification_log
           (user_id,asset_id,engine,market,recommendation,signature,quote_updated_at,sent_count,failed_count,trade_review_alert_id)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [userId, candidate.assetId, candidate.engine, market, candidate.status,
          `${candidate.engine}|${candidate.status}`, candidate.quoteAsOf, sentCount, failedCount, reviewId],
      );
    }
    if (statusChanged) {
      await workerQuery(
        `insert into public.candidate_signal_observations
           (user_id,market,engine,asset_id,status,ready,quote_as_of)
         values($1,$2,$3,$4,$5,$6,$7)`,
        [userId, market, candidate.engine, candidate.assetId, candidate.status,
          candidate.ready, candidate.quoteAsOf],
      );
    }
    await workerQuery(
      `insert into public.mobile_candidate_alert_state
         (user_id,market,engine,asset_id,last_status,was_ready,last_seen_at,last_sent_at)
         values($1,$2,$3,$4,$5,$6,now(),case when $7 then now() else null end)
       on conflict(user_id,market,engine,asset_id) do update set
         last_status=excluded.last_status,was_ready=excluded.was_ready,last_seen_at=now(),
         last_sent_at=case when $7 then now() else mobile_candidate_alert_state.last_sent_at end`,
      [userId, market, candidate.engine, candidate.assetId, candidate.status, candidate.ready, sentCount > 0],
    );
  }
  return { evaluated: candidates.length, alerts, delivered, candidates };
}

async function applyLiveRecoveryRechecks(trades: SwingLedgerTrade[], candidates: CandidateSignal[], userId: string) {
  const ready = new Map<string, CandidateSignal[]>();
  for (const candidate of candidates) {
    if (!candidate.ready || !candidate.execution) continue;
    const group = ready.get(candidate.assetId) ?? [];
    group.push(candidate);
    ready.set(candidate.assetId, group);
  }
  for (const trade of trades) {
    const recovery = trade.recovery;
    if (trade.status !== "OPEN" || !recovery) continue;
    if (recovery.freshSetup.status === "QUALIFIED" && recovery.freshSetup.engine === "STRONG_SWING") continue;
    // Re-confirm Momentum/Continuation from this scan before handing a persisted
    // qualification to the alert dispatcher.
    if (recovery.freshSetup.status === "QUALIFIED") recovery.freshSetup = {
      ...recovery.freshSetup, status: "RECENT_SIGNAL", blocker: "Awaiting a matching live strategy assessment",
    };
    if (!(trade.progress.recordedStopReclaim || recovery.status === "REBOUND_DETECTED" || recovery.status === "STOP_RECLAIMED")) continue;
    const candidate = ready.get(trade.assetId)?.find((signal) => {
      const quote = signal.execution;
      if (!quote?.quoteAt || !trade.quoteUpdatedAt) return false;
      const age = Date.now() - Date.parse(quote.quoteAt);
      return age >= 0 && age <= 300_000 && Date.parse(quote.quoteAt) === Date.parse(trade.quoteUpdatedAt)
        && quote.price !== null && quote.price === trade.currentPrice
        && quote.entry !== null && quote.stop !== null && quote.target !== null;
    });
    const execution = candidate?.execution;
    if (!candidate || !execution) continue;
    const engine = candidate.engine;
    const label = engine === "TREND_CONTINUATION" ? "Trend Continuation · Execution ready" : "Momentum Ignition V2 · Ready";
    const route = `/terminal/${trade.market.toLowerCase()}/strong-swing?model=${engine}`;
    const updated = await workerQuery<{ first_qualified_at: string }>(
      `update public.swing_trade_recovery_state r
          set fresh_setup_status='QUALIFIED', fresh_setup_engine=$1, fresh_setup_label=$2,
              fresh_setup_entry=$3, fresh_setup_stop=$4, fresh_setup_target=$5,
              fresh_setup_route=$6, fresh_setup_blocker=null, fresh_setup_checked_at=now(), quote_at=q.updated_at,
              fresh_setup_first_qualified_at=coalesce(r.fresh_setup_first_qualified_at,now())
         from public.latest_quotes q
        where r.trade_id=$7 and r.user_id=$8 and r.asset_id=q.asset_id
          and q.updated_at=$9::timestamptz and q.price=$10
        returning r.fresh_setup_first_qualified_at::text as first_qualified_at`,
      [engine, label, execution.entry, execution.stop, execution.target, route, trade.id, userId, execution.quoteAt, execution.price],
    );
    if (updated[0]) recovery.freshSetup = {
      status: "QUALIFIED", engine, label, entry: execution.entry, stop: execution.stop,
      target: execution.target, route, blocker: null, firstQualifiedAt: updated[0].first_qualified_at,
    };
  }
}

async function dispatchHighImpactNewsAlerts(
  userId: string,
  tokens: PushTokenRow[],
  market: "IN" | "US",
  preferences: MobileAlertPreferences,
): Promise<{ alerts: number; delivered: number }> {
  if (!newsAlertAllowed(preferences, isMarketOpenNow(market))) return { alerts: 0, delivered: 0 };
  const rows = await workerQuery<{ asset_id: string; ticker: string; verdict: string; summary: string }>(
    `select b.asset_id::text, a.ticker, b.verdict, b.summary
       from public.news_stock_briefs b
       join public.assets a on a.id = b.asset_id
      where b.market = $1
        and b.verdict = 'FILTER_OUT'
        and b.generated_at >= now() - interval '24 hours'
        and (
          exists (select 1 from public.swing_trade_ledger l where l.user_id = $2 and l.asset_id = b.asset_id and l.status = 'OPEN')
          or exists (select 1 from public.watchlist_items w where w.user_id = $2 and w.asset_id = b.asset_id)
        )
        and not exists (
          select 1 from public.browser_notification_events e
           where e.user_id = $2
             and e.market = $1
             and e.asset_id = b.asset_id
             and e.kind = 'NEWS_RISK'
             and e.signature = 'NEWS_HIGH_IMPACT|' || b.asset_id::text || '|' || b.verdict
             and e.market_date = (now() at time zone case when $1 = 'IN' then 'Asia/Kolkata' else 'America/New_York' end)::date
        )
      order by b.generated_at desc
      limit 5`,
    [market, userId],
  ).catch((error) => {
    console.error("[mobile-alerts] failed to query high-impact news briefs:", error);
    return [];
  });

  let alerts = 0;
  let delivered = 0;
  for (const row of rows) {
    const signature = `NEWS_HIGH_IMPACT|${row.asset_id}|${row.verdict}`;
    let inserted: Array<{ id: string }>;
    try {
      inserted = await workerQuery<{ id: string }>(
        `insert into public.browser_notification_events
           (user_id,market,kind,asset_id,title,body,route,signature,market_date)
         values($1,$2,'NEWS_RISK',$3,$4,$5,$6,$7,
           (now() at time zone case when $2='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date)
         on conflict(user_id,signature,market_date) do nothing
         returning id::text`,
        [
          userId, market, row.asset_id,
          `InvestoGenie: High-impact news · ${row.ticker}`,
          row.summary.slice(0, 180),
          `/terminal/${market.toLowerCase()}/news-swing`,
          signature,
        ],
      );
    } catch (error) {
      console.error(`[mobile-alerts] failed to insert NEWS_RISK notification for ${row.ticker}:`, error);
      continue;
    }
    if (!inserted.length) continue;
    alerts += 1;
    if (tokens.length) {
      const receipts = await sendExpoMessages(tokens, {
        title: `InvestoGenie: High-impact news`,
        body: `High-impact adverse news flagged for a tracked ${market} stock. Open News & AI to review.`,
        screen: "news-swing",
        market,
      });
      const { sentCount } = await recordDisabledTokens(tokens, receipts);
      delivered += sentCount;
    }
  }
  return { alerts, delivered };
}

interface RecoveryAlertStateRow {
  trade_id: string;
  last_alerted_recovery_status: string | null;
  last_alerted_fresh_setup_key: string | null;
}

async function dispatchTradeRecoveryAlerts(
  userId: string,
  tokens: PushTokenRow[],
  market: "IN" | "US",
  trades: SwingLedgerTrade[],
  preferences: MobileAlertPreferences,
): Promise<{ browserCreated: number; expoDelivered: number }> {
  const openWithRecovery = trades.filter((t) => t.status === "OPEN" && t.recovery);
  if (!openWithRecovery.length) return { browserCreated: 0, expoDelivered: 0 };

  const stateRows = await workerQuery<RecoveryAlertStateRow>(
    `select trade_id::text, last_alerted_recovery_status, last_alerted_fresh_setup_key
       from public.swing_trade_recovery_state
      where user_id = $1 and market = $2`,
    [userId, market],
  ).catch((error) => {
    console.error("[mobile-alerts] failed to load recovery alert state:", error);
    return [];
  });
  const stateByTrade = new Map(stateRows.map((row) => [row.trade_id, row]));

  let browserCreated = 0;
  let expoDelivered = 0;
  for (const trade of openWithRecovery) {
    const prevRow = stateByTrade.get(trade.id);
    const prevState = {
      lastAlertedRecoveryStatus: prevRow?.last_alerted_recovery_status ?? null,
      lastAlertedFreshSetupKey: prevRow?.last_alerted_fresh_setup_key ?? null,
    };
    const evalResult = buildRecoveryTransitionAlerts(trade, prevState);
    if (!evalResult.stateChanged || !evalResult.alerts.length) continue;

    if (!tradeAlertAllowed(preferences)) {
      await workerQuery(
        `update public.swing_trade_recovery_state
            set last_alerted_recovery_status = $1,
                last_alerted_fresh_setup_key = $2,
                last_alerted_at = now()
          where trade_id = $3::uuid and user_id = $4::uuid`,
        [evalResult.nextRecoveryStatus, evalResult.nextFreshSetupKey, trade.id, userId],
      );
      continue;
    }

    const claimed: RecoveryAlertCandidate[] = [];
    for (const candidate of evalResult.alerts) {
      let inserted: Array<{ id: string }>;
      try {
        inserted = await workerQuery<{ id: string }>(
          `insert into public.browser_notification_events
             (user_id,market,kind,asset_id,trade_id,title,body,route,signature,market_date)
           values($1,$2,'TRADE_RECOVERY',$3,$4,$5,$6,$7,$8,
             (now() at time zone case when $2='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date)
           on conflict(user_id,signature,market_date) do nothing
           returning id::text`,
          [
            userId, market, trade.assetId, trade.id,
            candidate.title, candidate.body, candidate.route, candidate.signature,
          ],
        );
      } catch (error) {
        // Leave candidate unclaimed so the next poll retries it instead of suppressing it.
        console.error(`[mobile-alerts] failed to insert TRADE_RECOVERY alert for ${trade.ticker}:`, error);
        continue;
      }
      claimed.push(candidate);
      if (!inserted.length) continue;

      browserCreated += 1;
      const receipts = tokens.length ? await sendExpoMessages(tokens, {
        title: candidate.pushTitle,
        body: candidate.pushBody,
        screen: "ledger",
        market,
      }) : [];
      const { sentCount, failedCount } = await recordDisabledTokens(tokens, receipts);
      await workerQuery(
        `insert into public.mobile_notification_log
           (user_id,trade_id,market,recommendation,signature,quote_updated_at,sent_count,failed_count)
         values($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          userId, trade.id, market, candidate.recommendation, candidate.signature,
          trade.recovery?.evaluatedAt ?? trade.quoteUpdatedAt ?? trade.quoteAsOf,
          sentCount, failedCount,
        ],
      );
      expoDelivered += sentCount;
    }

    const nextState = advanceRecoveryAlertState(prevState, claimed);
    if (nextState.stateChanged) {
      await workerQuery(
        `update public.swing_trade_recovery_state
            set last_alerted_recovery_status = $1,
                last_alerted_fresh_setup_key = $2,
                last_alerted_at = now()
          where trade_id = $3::uuid and user_id = $4::uuid`,
        [nextState.lastAlertedRecoveryStatus, nextState.lastAlertedFreshSetupKey, trade.id, userId],
      );
    }
  }
  return { browserCreated, expoDelivered };
}

async function dispatchCoreRotationRegimeAlert(
  userId: string,
  tokens: PushTokenRow[],
  market: "IN" | "US",
  runCache: AlertRunCache,
  preferences: MobileAlertPreferences,
): Promise<{ alerts: number; delivered: number }> {
  const rotation = await cachedByKey(runCache.rotation, market, () =>
    getMomentumRotationSleeve(market).catch((error) => {
      console.error("[mobile-alerts] core rotation fetch failed:", error);
      return null;
    }),
  );
  if (!rotation || rotation.regime === "UNVERIFIED") return { alerts: 0, delivered: 0 };

  const lastRows = await workerQuery<{ signature: string }>(
    `select signature from public.browser_notification_events
      where user_id = $1 and market = $2 and signature like $3
      order by created_at desc limit 1`,
    [userId, market, `CORE_ROTATION_REGIME|${market}|%`],
  ).catch(() => []);
  const previousRegime = lastRows[0]?.signature?.split("|")[2] ?? null;

  // Record initial baseline silently once so first deploy does not send a false transition alert.
  if (previousRegime === null) {
    await workerQuery(
      `insert into public.browser_notification_events
         (user_id,market,kind,title,body,route,signature,market_date)
       values($1,$2,'TACTICAL_RADAR',$3,$4,$5,$6,
         (now() at time zone case when $2='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date)
       on conflict(user_id,signature,market_date) do nothing`,
      [
        userId, market,
        `Core Rotation monitoring active (${market})`,
        `Initial regime baseline recorded as ${rotation.regime}. Alerts fire only when the benchmark crosses its 50DMA.`,
        `/terminal/${market.toLowerCase()}/top-picks`,
        `CORE_ROTATION_REGIME|${market}|${rotation.regime}`,
      ],
    ).catch(() => undefined);
    return { alerts: 0, delivered: 0 };
  }

  const alert = coreRotationTransitionAlert(market, rotation, previousRegime);
  if (!alert || !preferences.tacticalRadarNew) return { alerts: 0, delivered: 0 };

  const inserted = await workerQuery<{ id: string }>(
    `insert into public.browser_notification_events
       (user_id,market,kind,title,body,route,signature,market_date)
     values($1,$2,'TACTICAL_RADAR',$3,$4,$5,$6,
       (now() at time zone case when $2='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date)
     on conflict(user_id,signature,market_date) do nothing
     returning id::text`,
    [userId, market, alert.title, alert.body, alert.route, alert.signature],
  ).catch((error) => {
    console.error("[mobile-alerts] failed to insert core rotation alert:", error);
    return [];
  });
  if (!inserted.length) return { alerts: 0, delivered: 0 };

  let delivered = 0;
  if (tokens.length) {
    const receipts = await sendExpoMessages(tokens, {
      title: alert.pushTitle,
      body: alert.pushBody,
      screen: "top-picks",
      market,
    });
    delivered = (await recordDisabledTokens(tokens, receipts)).sentCount;
  }
  return { alerts: 1, delivered };
}

export async function dispatchMobileTradeAlerts(markets: Array<"IN" | "US">) {
  const tokens = await workerQuery<PushTokenRow>(
    `select id,user_id,expo_push_token from public.mobile_push_tokens where enabled order by user_id,id`,
  );
  const byUser = new Map<string, PushTokenRow[]>();
  for (const token of tokens) byUser.set(token.user_id, [...(byUser.get(token.user_id) ?? []), token]);
  // Candidate evaluation is production monitoring, not a side effect of push
  // registration. Evaluate every account even when it has no enabled device.
  const users = await workerQuery<{ id: string }>(`select id from public.users order by created_at,id`);
  for (const user of users) if (!byUser.has(user.id)) byUser.set(user.id, []);
  let evaluated = 0;
  let alerts = 0;
  let delivered = 0;
  let candidateEvaluated = 0;
  let candidateAlerts = 0;
  let candidateDelivered = 0;
  let recoveryBrowserAlerts = 0;
  let recoveryPushDelivered = 0;
  const runCache = createAlertRunCache();
  for (const [userId, userTokens] of byUser) {
    const preferences = await getMobileAlertPreferences(userId);
    for (const market of markets) {
      const candidateSummary = await dispatchCandidateAlerts(userId, userTokens, market, runCache, preferences);
      candidateEvaluated += candidateSummary.evaluated;
      candidateAlerts += candidateSummary.alerts;
      candidateDelivered += candidateSummary.delivered;
      const rotationSummary = await dispatchCoreRotationRegimeAlert(userId, userTokens, market, runCache, preferences);
      alerts += rotationSummary.alerts;
      delivered += rotationSummary.delivered;
      const newsSummary = await dispatchHighImpactNewsAlerts(userId, userTokens, market, preferences);
      alerts += newsSummary.alerts;
      delivered += newsSummary.delivered;
      const trades = await getSwingTradeLedger(userId, market);
      await applyLiveRecoveryRechecks(trades, candidateSummary.candidates, userId);
      for (const trade of trades) {
        const signature = tradeAlertSignature(trade);
        if (!signature) continue;
        evaluated += 1;
        const previous = await workerQuery<AlertStateRow>(
          `select last_signature from public.mobile_trade_alert_state where user_id=$1 and trade_id=$2`,
          [userId, trade.id],
        );
        if (!shouldSendTradeAlert(previous[0]?.last_signature ?? null, signature)) continue;
        if (!tradeAlertAllowed(preferences)) {
          // Keep state current while delivery is disabled so re-enabling does not
          // emit a stale risk transition from an earlier scheduler run.
          await workerQuery(
            `insert into public.mobile_trade_alert_state(user_id,trade_id,market,last_signature,last_recommendation,last_sent_at)
             values($1,$2,$3,$4,$5,now())
             on conflict(user_id,trade_id) do update set market=excluded.market,
               last_signature=excluded.last_signature,last_recommendation=excluded.last_recommendation,last_sent_at=now()`,
            [userId, trade.id, market, signature, trade.risk.recommendation],
          );
          continue;
        }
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
        const browserTitle = watch
          ? `InvestoGenie · ${trade.ticker} ${watch.badgeLabel}`
          : "InvestoGenie trade alert";
        const browserBody = watch
          ? `${trade.ticker}: ${watch.headline}. ${watch.requiredAction}`.slice(0, 240)
          : `${trade.ticker}: ${trade.risk.recommendation.replaceAll("_", " ")}. Open Trade Ledger to review it.`;
        await workerQuery(
          `insert into public.browser_notification_events
             (user_id,market,kind,asset_id,trade_id,title,body,route,signature,market_date)
           values($1,$2,'TRADE_ACTION',$3,$4,$5,$6,$7,$8,
             (now() at time zone case when $2='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date)
           on conflict(user_id,signature,market_date) do nothing`,
          [userId, market, trade.assetId, trade.id, browserTitle, browserBody,
            `/terminal/${market.toLowerCase()}/trade-ledger`, signature],
        );
        const receipts = userTokens.length ? await sendExpoMessages(userTokens, {
          title: "InvestoGenie trade alert",
          body: "An open trade status changed. Open Trade Ledger to review the latest server assessment.",
          screen: "ledger", market,
        }) : [];
        const { sentCount, failedCount } = await recordDisabledTokens(userTokens, receipts);
        await workerQuery(
          `insert into public.mobile_trade_alert_state(user_id,trade_id,market,last_signature,last_recommendation,last_sent_at)
           values($1,$2,$3,$4,$5,now())
           on conflict(user_id,trade_id) do update set market=excluded.market,
             last_signature=excluded.last_signature,last_recommendation=excluded.last_recommendation,last_sent_at=now()`,
          [userId, trade.id, market, signature, trade.risk.recommendation],
        );
        await workerQuery(
          `insert into public.mobile_notification_log
             (user_id,trade_id,market,recommendation,signature,quote_updated_at,sent_count,failed_count)
           values($1,$2,$3,$4,$5,$6,$7,$8)`,
          [userId, trade.id, market, trade.risk.recommendation, signature,
            trade.quoteUpdatedAt || trade.quoteAsOf, sentCount, failedCount],
        );
        alerts += 1;
        delivered += sentCount;
      }
      const recoverySummary = await dispatchTradeRecoveryAlerts(userId, userTokens, market, trades, preferences);
      recoveryBrowserAlerts += recoverySummary.browserCreated;
      recoveryPushDelivered += recoverySummary.expoDelivered;
    }
  }
  return {
    users: byUser.size,
    evaluated,
    alerts,
    delivered,
    candidateEvaluated,
    candidateAlerts,
    candidateDelivered,
    recoveryBrowserAlerts,
    recoveryPushDelivered,
  };
}
