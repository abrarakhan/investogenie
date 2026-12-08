import { Fragment, Suspense, lazy, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { getScreenCatalog, type Market, type MobileUser } from "../api";
import { BrandCrest } from "../design/BrandCrest";
import { TabIcon } from "../design/Icons";
import { colors, hapticSelection, radius, spacing } from "../design/tokens";
import { registerDeviceNotifications } from "../deviceSecurity";
import { DiscoverHub } from "../features/discover/DiscoverHub";
import { HomeScreen } from "../features/home/HomeScreen";
import { MoreHub } from "../features/more/MoreHub";
import { MOBILE_FEATURES, supportedMobileFeatures, type MobileFeatureEntry } from "../features/registry";
import { StrategiesHub } from "../features/strategies/StrategiesHub";
import {
  DESTINATIONS,
  featuresForDestination,
  type DeepLinkTarget,
  type DestinationKey,
} from "./navigation";

const LazyNewsSwing = lazy(() => import("../features/NewsSwing"));
const LazyTradeLedger = lazy(() => import("../features/TradeLedger"));
const LazyServerCardScreen = lazy(() => import("../features/ServerCardScreen"));

const CenteredLoader = () => (
  <View style={styles.center}>
    <ActivityIndicator color={colors.gold} />
  </View>
);

export function AppShell({
  user,
  market,
  onMarketChange,
  deepLink,
  onDeepLinkHandled,
  onLogout,
}: {
  user: MobileUser;
  market: Market;
  onMarketChange: (market: Market) => void;
  deepLink: DeepLinkTarget | null;
  onDeepLinkHandled: () => void;
  onLogout: () => void;
}) {
  const [destination, setDestination] = useState<DestinationKey>("home");
  const [discoverKey, setDiscoverKey] = useState("stock-screener");
  const [strategyKey, setStrategyKey] = useState("strong-swing");
  const [portfolioKey, setPortfolioKey] = useState("trade-ledger");
  const [moreKey, setMoreKey] = useState<string | null>(null);
  const [screens, setScreens] = useState<MobileFeatureEntry[]>(MOBILE_FEATURES);
  const [notificationStatus, setNotificationStatus] = useState("");

  useEffect(() => {
    void getScreenCatalog()
      .then((result) => {
        const supported = supportedMobileFeatures(result.screens);
        if (supported.length) setScreens(supported);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void registerDeviceNotifications()
      .then(setNotificationStatus)
      .catch(() => setNotificationStatus("Push registration is temporarily unavailable."));
  }, []);

  const activeDestination = deepLink?.destination ?? destination;
  const activeDiscoverKey = deepLink?.destination === "discover" && deepLink.screenKey ? deepLink.screenKey : discoverKey;
  const activeStrategyKey = deepLink?.destination === "strategies" && deepLink.screenKey ? deepLink.screenKey : strategyKey;
  const activePortfolioKey = deepLink?.destination === "portfolio" && deepLink.screenKey ? deepLink.screenKey : portfolioKey;

  const selectDestination = (next: DestinationKey) => {
    if (next !== activeDestination) hapticSelection();
    setDestination(next);
    if (deepLink) onDeepLinkHandled();
  };

  const renderFeature = (feature: MobileFeatureEntry) => {
    if (feature.kind === "native" && feature.key === "news-swing") {
      return (
        <Fragment key={`news-swing:${market}`}>
          <Suspense fallback={<CenteredLoader />}>
            <LazyNewsSwing market={market} />
          </Suspense>
        </Fragment>
      );
    }
    if (feature.kind === "native" && feature.key === "trade-ledger") {
      return (
        <Fragment key={`trade-ledger:${market}`}>
          <Suspense fallback={<CenteredLoader />}>
            <LazyTradeLedger market={market} />
          </Suspense>
        </Fragment>
      );
    }
    return (
      <Suspense key={`${feature.key}:${market}`} fallback={<CenteredLoader />}>
        <LazyServerCardScreen screenKey={feature.key} title={feature.title} market={market} />
      </Suspense>
    );
  };

  const navigateTo = (nextDestination: DestinationKey, screenKey?: string) => {
    setDestination(nextDestination);
    if (nextDestination === "discover" && screenKey) setDiscoverKey(screenKey);
    if (nextDestination === "strategies" && screenKey) setStrategyKey(screenKey);
    if (nextDestination === "portfolio" && screenKey) setPortfolioKey(screenKey);
    if (nextDestination === "more") setMoreKey(screenKey ?? null);
    if (deepLink) onDeepLinkHandled();
  };

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <View style={styles.brandRow}>
          <BrandCrest size={26} />
          <View>
            <Text style={styles.brand}>
              INVESTO<Text style={styles.accent}>GENIE</Text>
            </Text>
            <Text style={styles.brandSub}>PRIVATE DESK</Text>
          </View>
        </View>
        <View style={styles.marketSwitch}>
          {(["IN", "US"] as Market[]).map((value) => {
            const active = market === value;
            return (
              <Pressable
                key={value}
                onPress={() => {
                  if (!active) hapticSelection();
                  onMarketChange(value);
                  if (deepLink) navigateTo(activeDestination, deepLink.screenKey);
                }}
                style={[styles.marketBtn, active && styles.marketBtnActive]}
              >
                <Text style={active ? styles.marketTextActive : styles.marketText}>
                  {value === "IN" ? "IN · NSE" : "US"}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.flex}>
        {activeDestination === "home" && <HomeScreen market={market} onNavigate={navigateTo} />}
        {activeDestination === "discover" && (
          <DiscoverHub
            market={market}
            features={featuresForDestination(screens, "discover")}
            selectedKey={activeDiscoverKey}
            onSelectKey={(key) => {
              setDiscoverKey(key);
              if (deepLink) onDeepLinkHandled();
            }}
            renderFeature={renderFeature}
          />
        )}
        {activeDestination === "strategies" && (
          <StrategiesHub
            market={market}
            features={featuresForDestination(screens, "strategies")}
            selectedKey={activeStrategyKey}
            onSelectKey={(key) => {
              setStrategyKey(key);
              if (deepLink) onDeepLinkHandled();
            }}
            renderFeature={renderFeature}
          />
        )}
        {activeDestination === "portfolio" && (
          <View style={styles.flex}>
            <View style={styles.subBar}>
              {(["trade-ledger", "mutual-funds"] as const).map((key) => {
                const isActive = activePortfolioKey === key;
                return (
                  <Pressable
                    key={key}
                    onPress={() => {
                      if (!isActive) hapticSelection();
                      setPortfolioKey(key);
                      if (deepLink) onDeepLinkHandled();
                    }}
                    style={[styles.subPill, isActive && styles.subPillActive]}
                  >
                    <Text style={isActive ? styles.subPillTextActive : styles.subPillText}>
                      {key === "trade-ledger" ? "Trade Ledger" : "Mutual Funds"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.flex}>
              {activePortfolioKey === "mutual-funds" ? (
                <Suspense key={`mutual-funds:${market}`} fallback={<CenteredLoader />}>
                  <LazyServerCardScreen screenKey="mutual-funds" title="Mutual Funds" market={market} />
                </Suspense>
              ) : (
                <Fragment key={`trade-ledger:${market}`}>
                  <Suspense fallback={<CenteredLoader />}>
                    <LazyTradeLedger market={market} />
                  </Suspense>
                </Fragment>
              )}
            </View>
          </View>
        )}
        {activeDestination === "more" && (
          <MoreHub
            user={user}
            market={market}
            notificationStatus={notificationStatus}
            features={featuresForDestination(screens, "more")}
            initialFeatureKey={deepLink?.destination === "more" ? deepLink.screenKey ?? moreKey : moreKey}
            onClearInitialFeature={() => {
              setMoreKey(null);
              if (deepLink) onDeepLinkHandled();
            }}
            onLogout={onLogout}
            renderFeature={renderFeature}
          />
        )}
      </View>

      <View style={styles.bottomBar}>
        {DESTINATIONS.map((item) => {
          const active = activeDestination === item.key;
          return (
            <Pressable
              key={item.key}
              onPress={() => selectDestination(item.key)}
              style={styles.navItem}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
            >
              {active && <View style={styles.activeIndicator} />}
              <TabIcon name={item.key} color={active ? colors.goldLight : colors.textSubtle} size={20} />
              <Text style={[styles.navLabel, active && styles.navActive]}>{item.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.bg },
  header: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomColor: colors.border,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.bg,
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  brand: {
    color: colors.text,
    fontSize: 15,
    fontWeight: "800",
    letterSpacing: 2.4,
  },
  accent: { color: colors.goldLight },
  brandSub: {
    color: colors.textSubtle,
    fontSize: 8.5,
    fontWeight: "800",
    letterSpacing: 1.8,
    marginTop: 1,
  },
  marketSwitch: {
    flexDirection: "row",
    backgroundColor: colors.surface,
    borderColor: colors.borderStrong,
    borderWidth: 1,
    borderRadius: radius.pill,
    padding: 3,
    gap: 2,
  },
  marketBtn: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  marketBtnActive: {
    backgroundColor: colors.goldBg,
    borderWidth: 1,
    borderColor: colors.goldBorder,
  },
  marketText: { color: colors.textMuted, fontSize: 10.5, fontWeight: "800", letterSpacing: 0.6 },
  marketTextActive: { color: colors.goldLight, fontSize: 10.5, fontWeight: "900", letterSpacing: 0.6 },
  subBar: {
    flexDirection: "row",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
    gap: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.bg,
  },
  subPill: {
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface,
    paddingHorizontal: 15,
    paddingVertical: 7,
  },
  subPillActive: {
    borderColor: colors.goldBorder,
    backgroundColor: colors.goldBg,
  },
  subPillText: { color: colors.textMuted, fontSize: 12, fontWeight: "800", letterSpacing: 0.2 },
  subPillTextActive: { color: colors.goldLight, fontSize: 12, fontWeight: "900", letterSpacing: 0.2 },
  bottomBar: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
    paddingTop: 4,
    paddingBottom: 6,
  },
  navItem: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 52,
    gap: 4,
    position: "relative",
  },
  activeIndicator: {
    position: "absolute",
    top: -4,
    width: 28,
    height: 2,
    borderRadius: 2,
    backgroundColor: colors.gold,
  },
  navLabel: {
    color: colors.textSubtle,
    fontSize: 9.5,
    fontWeight: "800",
    letterSpacing: 0.6,
    textTransform: "uppercase",
  },
  navActive: { color: colors.goldLight },
});
