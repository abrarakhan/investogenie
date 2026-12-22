import * as SecureStore from "expo-secure-store";
import {
  clearScreenCache, isCacheableScreenPath, readScreenCache, writeScreenCache,
  type ScreenCacheEntry,
} from "./data/cache";

const TOKEN_KEY = "investogenie.mobile.token";
const configuredApiUrl = process.env.EXPO_PUBLIC_API_URL?.trim();
const API_URL = (configuredApiUrl || "http://localhost:3000").replace(/\/$/, "");
const responseCache = new Map<string, { etag: string; payload: unknown }>();
let activeUserId: string | null = null;

export function apiConfigurationError(): string | null {
  if (!configuredApiUrl && !__DEV__) return "This build has no InvestoGenie server configured.";
  if (!/^https:\/\//.test(API_URL) && !__DEV__) return "Production builds require an HTTPS InvestoGenie server.";
  return null;
}

export type Market = "IN" | "US";

export interface MobileUser { id: string; email: string; mustChangePassword?: boolean }

export interface StrongCandidate {
  assetId: string;
  ticker: string;
  exchange?: string | null;
  status: "EXECUTION_READY" | "WAIT_FOR_ENTRY" | "WATCHLIST" | "UNVERIFIED" | "RISK_OFF" | "INVALIDATED";
  strengthScore: number;
  strongSwingRank: number;
  lastQuote: number | null;
  latestClose: number;
  latestDate: string;
  strongEntry: number;
  strongTarget: number;
  strongStop: number;
  strongTrail: number;
  strongExpectedDays: number;
  fiveDayReturnPct: number | null;
  tenDayReturnPct: number | null;
  gates: Array<{ key: string; label: string; passed: boolean; detail: string }>;
  /** Server-held execution plan for an EXECUTION_READY candidate; purchases reference it. */
  planId?: string | null;
}

export interface NewsEvidence {
  articleId: string;
  title: string;
  url: string;
  sourceName: string | null;
  publishedAt: string;
  direction: "POSITIVE" | "NEGATIVE" | "NEUTRAL";
  rationale: string;
}

export interface NewsSwingCandidate extends StrongCandidate {
  technicalScore: number;
  newsAdjustment: number;
  combinedScore: number;
  state: "FAVORED" | "NEUTRAL" | "CAUTION" | "RISK_OFF";
  news: NewsEvidence[];
}

export interface LedgerTrade {
  id: string;
  assetId: string;
  ticker: string;
  assetName: string | null;
  exchange: string | null;
  status: "OPEN" | "CLOSED";
  boughtOn: string;
  buyPrice: number;
  quantity: number;
  remainingQuantity: number;
  currentPrice: number | null;
  quoteUpdatedAt: string | null;
  projectedTarget: number;
  projectedStop: number;
  effectiveTrailingStop: number | null;
  realizedPnlValue: number;
  progress: {
    recordedStopReclaim?: { stop: number; improvementPerShare: number; short: boolean };
    investedValue: number;
    currentValue: number | null;
    pnlValue: number | null;
    pnlPct: number | null;
    daysHeld: number;
    daysRemaining: number;
    remainingUpsidePct: number | null;
    state: string;
  };
  risk: { state: string; recommendation: string; reasons: string[] };
  riskWatch?: {
    level: "BREACHED" | "BREACHED_INTACT" | "NEAR_STOP" | "TARGET_HIT" | "ACTION_REQUIRED" | "CAUTION" | "UNVERIFIED" | "SAFE";
    badgeLabel: string;
    stopLevel: number | null;
    distanceToStopPct: number | null;
    headline: string;
    requiredAction: string;
    holdPath?: string | null;
    trendIntact?: boolean;
    expectedTargetText?: string | null;
    expectedTimingText?: string | null;
    downsideWatchText?: string | null;
    healthSummaryText?: string | null;
  } | null;
  revisedPlan: {
    action: "FOLLOW_ORIGINAL" | "EXTEND_RUNNER" | "PROTECT_PROFIT" | "PROTECT_RECOVERY" | "EXIT" | "UNAVAILABLE";
    label: string;
    revisedTarget: number | null;
    historicalTarget?: number | null;
    historicalMedianTarget?: number | null;
    historicalDaysToPeak?: number | null;
    historicalTypicalPullbackPct?: number | null;
    historicalTypicalPullbackPrice?: number | null;
    historicalEndReturnPct?: number | null;
    high52w?: number | null;
    sixMonthReturnPct?: number | null;
    historicalSampleSize?: number;
    historicalHorizon?: number;
    protectiveStop: number | null;
    remainingUpsidePct: number | null;
    originalPlanBreached: boolean;
    atUpperCircuit: boolean;
    reasons: string[];
  };
  firstStopBreachedAt?: string | null;
  firstStopBreachPrice?: number | null;
  firstStopBreachStopLevel?: number | null;
  firstStopBreachSource?: string | null;
  recovery?: {
    status: "NONE" | "REBOUND_DETECTED" | "STOP_RECLAIMED" | "UNVERIFIED";
    headline: string | null;
    move2dPct: number | null;
    volumePace: number | null;
    relativeStrength20d: number | null;
    sectorThrustGroup: string | null;
    firstDetectedAt: string | null;
    evaluatedAt: string | null;
    freshSetup: {
      status: "NONE" | "QUALIFIED" | "RECENT_SIGNAL" | "BLOCKED";
      engine: string | null;
      label: string | null;
      entry: number | null;
      stop: number | null;
      target: number | null;
      route: string | null;
      blocker: string | null;
      firstQualifiedAt: string | null;
    };
  } | null;
  exits: Array<{ id: string; soldOn: string; quantity: number; exitPrice: number; saleValue: number; reason: string | null; realizedPnlValue: number }>;
}

export interface CandlePoint { date: string; open: number; high: number; low: number; close: number; volume: number | null }

export interface MobileIntradaySeries {
  ticker: string;
  exchange: string;
  provisional: boolean;
  intervalMinutes: number;
  bars: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number | null }>;
}

export interface LedgerSummary {
  openCount: number;
  closedCount: number;
  openInvestedValue: number;
  unrealizedPnlValue: number;
  realizedPnlValue: number;
  overallPnlValue: number;
  totalInvestedValue: number;
  capitalEmployedValue: number;
  currentOpenValue: number;
  roiPct: number | null;
  xirrPct: number | null;
}

/** An HTTP error from the server, keeping the status so callers can tell 401 from an outage. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const configurationError = apiConfigurationError();
  if (configurationError) throw new Error(configurationError);
  const token = await SecureStore.getItemAsync(TOKEN_KEY);
  const method = (init.method ?? "GET").toUpperCase();
  const diskCacheable = method === "GET" && !!activeUserId && isCacheableScreenPath(path);
  let cached = method === "GET" ? responseCache.get(path) : undefined;
  if (!cached && diskCacheable && activeUserId) {
    const disk = await readScreenCache<T>(activeUserId, path);
    if (disk?.etag) {
      cached = { etag: disk.etag, payload: disk.payload };
      responseCache.set(path, cached);
    }
  }
  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cached ? { "If-None-Match": cached.etag } : {}),
      ...init.headers,
    },
  });
  if (response.status === 304 && cached) {
    if (diskCacheable && activeUserId) writeScreenCache(activeUserId, path, cached.etag, cached.payload);
    return cached.payload as T;
  }
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, payload?.error || `Request failed (${response.status})`);
  const etag = response.headers.get("etag");
  if (method === "GET" && etag) responseCache.set(path, { etag, payload });
  if (diskCacheable && activeUserId && payload) writeScreenCache(activeUserId, path, etag, payload);
  return payload as T;
}

/** Stable request identity for server-side mutation deduplication. */
export function createMutationKey(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    const value = character === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function mutation<T>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown, key = createMutationKey()): Promise<T> {
  return request<T>(path, {
    method,
    headers: { "Idempotency-Key": key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export async function restoreSession(): Promise<MobileUser | null> {
  if (!(await SecureStore.getItemAsync(TOKEN_KEY))) return null;
  try {
    const result = await request<{ user: MobileUser }>("/api/v1/mobile/me");
    activeUserId = result.user.id;
    return result.user;
  } catch (cause) {
    // Only a rejected token signs the user out. Offline or a server outage at launch must not
    // discard a valid session; rethrow so the app can offer a retry.
    if (cause instanceof ApiError && cause.status === 401) {
      await SecureStore.deleteItemAsync(TOKEN_KEY);
      activeUserId = null;
      responseCache.clear();
      clearScreenCache();
      return null;
    }
    throw cause;
  }
}

export async function login(email: string, password: string): Promise<MobileUser> {
  const result = await request<{ token: string; user: MobileUser }>("/api/v1/mobile/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password, deviceName: "InvestoGenie Android/iOS" }),
  });
  await SecureStore.setItemAsync(TOKEN_KEY, result.token);
  activeUserId = result.user.id;
  responseCache.clear();
  clearScreenCache();
  return result.user;
}

export async function signup(
  email: string,
  password: string,
  confirmPassword: string,
): Promise<MobileUser> {
  const result = await request<{ token: string; user: MobileUser }>("/api/v1/mobile/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email, password, confirmPassword, deviceName: "InvestoGenie Android/iOS" }),
  });
  await SecureStore.setItemAsync(TOKEN_KEY, result.token);
  activeUserId = result.user.id;
  responseCache.clear();
  clearScreenCache();
  return result.user;
}

export async function changePassword(
  password: string,
  confirmPassword: string,
): Promise<MobileUser> {
  const result = await request<{ ok: true; user: MobileUser }>("/api/v1/mobile/auth/change-password", {
    method: "POST",
    body: JSON.stringify({ password, confirmPassword }),
  });
  return result.user;
}

export async function logout(): Promise<void> {
  try {
    await request("/api/v1/mobile/push-token", { method: "DELETE" }).catch(() => undefined);
    await request("/api/v1/mobile/auth/logout", { method: "DELETE" });
  } finally {
    await SecureStore.deleteItemAsync(TOKEN_KEY);
    activeUserId = null;
    responseCache.clear();
    clearScreenCache();
  }
}

export interface MobileAlertPreferences {
  executionReady: boolean;
  strongSwingReady: boolean;
  momentumV2Ready: boolean;
  trendContinuationReady: boolean;
  tacticalRadarNew: boolean;
  midwaySetups: boolean;
  ledgerRiskAlerts: boolean;
  newsHighImpact: boolean;
  quietHoursEnabled: boolean;
  updatedAt: string | null;
}

export function getAlertPreferences() {
  return request<{ preferences: MobileAlertPreferences }>("/api/v1/mobile/alerts");
}

export function updateAlertPreferences(patch: Partial<Omit<MobileAlertPreferences, "updatedAt">>) {
  return mutation<{ preferences: MobileAlertPreferences }>("/api/v1/mobile/alerts", "PATCH", patch);
}

export interface MobileWatchlistItem {
  id: string;
  assetId: string;
  ticker: string;
  name: string | null;
  exchange: string;
  price: number | null;
  changePct: number | null;
  asOf: string | null;
}

export function getWatchlist(market: Market) {
  return request<{ market: Market; items: MobileWatchlistItem[] }>(`/api/v1/mobile/watchlists?market=${market}`);
}

export function addToWatchlist(market: Market, ticker: string, idempotencyKey?: string) {
  return mutation<{ ok: true; id: string | null }>("/api/v1/mobile/watchlists", "POST", { market, ticker }, idempotencyKey);
}

export function removeFromWatchlist(id: string, idempotencyKey?: string) {
  return mutation<{ ok: true }>(`/api/v1/mobile/watchlists?id=${encodeURIComponent(id)}`, "DELETE", undefined, idempotencyKey);
}

export function registerPushToken(token: string, platform: "android" | "ios") {
  return request<{ ok: true }>("/api/v1/mobile/push-token", {
    method: "POST", body: JSON.stringify({ token, platform }),
  });
}

export function getNewsSwing(market: Market) {
  return request<{
    generatedAt: string;
    lastFetchedAt: string | null;
    articleCount: number;
    impactCount: number;
    candidates: NewsSwingCandidate[];
  }>(`/api/v1/mobile/news-swing?market=${market}`);
}

export function getLedger(market: Market) {
  return request<{ generatedAt: string; summary: LedgerSummary; trades: LedgerTrade[] }>(
    `/api/v1/mobile/trade-ledger?market=${market}`,
  );
}

export function getCandles(market: Market, ticker: string, days = 90) {
  return request<{ candle: { ticker: string; points: CandlePoint[] } | null }>(
    `/api/v1/mobile/candles?market=${market}&ticker=${encodeURIComponent(ticker)}&days=${days}`,
  );
}

export function getIntraday(market: Market, ticker: string, range: "1D" | "5D") {
  return request<{ series: MobileIntradaySeries | null }>(
    `/api/v1/mobile/intraday?market=${market}&ticker=${encodeURIComponent(ticker)}&range=${range}`,
  );
}

/** A Strong Swing purchase sends only the plan id; the server reads every level from the plan. */
export function createTrade(input: {
  assetId: string; market: Market; boughtOn: string; buyPrice: number; quantity: number;
  strategyKey: TradeAction["strategyKey"]; planId: string;
}, idempotencyKey?: string) {
  return mutation<{ id: string }>("/api/v1/mobile/trade-ledger", "POST", input, idempotencyKey);
}

export function updateTrade(tradeId: string, input: {
  market: Market; boughtOn: string; buyPrice: number; quantity: number; notes?: string;
}, idempotencyKey?: string) {
  return mutation<{ ok: true }>(`/api/v1/mobile/trade-ledger/${tradeId}`, "PATCH", input, idempotencyKey);
}

export function deleteTrade(tradeId: string, idempotencyKey?: string) {
  return mutation<void>(`/api/v1/mobile/trade-ledger/${tradeId}`, "DELETE", undefined, idempotencyKey);
}

export function recordSale(tradeId: string, input: {
  market: Market; soldOn: string; quantity: number; exitPrice: number; reason?: string;
}, idempotencyKey?: string) {
  return mutation<{ ok: true }>(`/api/v1/mobile/trade-ledger/${tradeId}/sales`, "POST", input, idempotencyKey);
}

export function updateSale(tradeId: string, saleId: string, input: {
  market: Market; soldOn: string; quantity: number; exitPrice: number; reason?: string;
}, idempotencyKey?: string) {
  return mutation<{ ok: true }>(`/api/v1/mobile/trade-ledger/${tradeId}/sales/${saleId}`, "PATCH", input, idempotencyKey);
}

// ---- Server-driven screens -----------------------------------------------------------------
// Mirrors lib/mobileScreens.ts. The server computes and formats every value; the app renders
// these cards as-is, so new screens or fields ship without an Android or iOS release.

export type ScreenTone = "positive" | "negative" | "warning" | "neutral";

export interface ScreenCatalogEntry { key: string; title: string; tabLabel: string; kind: "native" | "cards" }

export interface ScreenCard {
  id: string;
  title: string;
  subtitle: string;
  badge: { label: string; tone: ScreenTone } | null;
  pills?: Array<{ label: string; tone: ScreenTone }>;
  score: string | null;
  metrics: Array<{ label: string; value: string; tone?: ScreenTone }>;
  footer: string | null;
  chartTicker: string | null;
  guidance: string | null;
  sections: Array<{ title: string; rows: Array<{ label: string; value?: string; detail?: string; passed?: boolean }> }>;
  /** Present only for an execution-ready candidate with a server-held plan. */
  trade?: TradeAction | null;
}

/** A plan-backed purchase: only the plan id is sent, and the server reads every level from it. */
export interface TradeAction { assetId: string; ticker: string; strategyKey: "STRONG_SWING" | "MOMENTUM_IGNITION" | "TREND_CONTINUATION"; planId: string; suggestedPrice: number }

export interface ScreenOption { param: string; label: string; value: string; choices: Array<{ value: string; label: string }> }

export interface MobileScreen {
  key: string;
  title: string;
  subtitle: string;
  generatedAt: string;
  summary: string | null;
  notice: string | null;
  options: ScreenOption[];
  searchable: boolean;
  cards: ScreenCard[];
  pagination?: { nextCursor: string | null; total: number; pageSize: number };
}

export function getScreenCatalog() {
  return request<{ screens: ScreenCatalogEntry[] }>("/api/v1/mobile/screens");
}

function screenPath(key: string, market: Market, params: Record<string, string> = {}, cursor?: string): string {
  const query = new URLSearchParams({ ...params, market, limit: "20", ...(cursor ? { cursor } : {}) });
  return `/api/v1/mobile/screens/${encodeURIComponent(key)}?${query.toString()}`;
}

export function peekCachedScreen(
  key: string,
  market: Market,
  params: Record<string, string> = {},
): Promise<ScreenCacheEntry<MobileScreen> | null> {
  if (!activeUserId) return Promise.resolve(null);
  return readScreenCache<MobileScreen>(activeUserId, screenPath(key, market, params));
}

export function getScreen(key: string, market: Market, params: Record<string, string> = {}, cursor?: string) {
  return request<MobileScreen>(screenPath(key, market, params, cursor));
}
