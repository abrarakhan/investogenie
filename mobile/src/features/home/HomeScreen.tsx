import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { getLedger, type LedgerSummary, type Market } from "../../api";
import type { DestinationKey } from "../../app/navigation";
import { Card } from "../../design/Card";
import { Pill } from "../../design/Pill";
import { colors, hapticSelection, radius, spacing, tabularNums, typography } from "../../design/tokens";
import { money, pct } from "../../format";
import ServerCardScreen from "../ServerCardScreen";

export function HomeScreen({
  market,
  onNavigate,
}: {
  market: Market;
  onNavigate: (destination: DestinationKey, screenKey?: string) => void;
}) {
  const [summary, setSummary] = useState<LedgerSummary | null>(null);

  useEffect(() => {
    let active = true;
    getLedger(market)
      .then((result) => {
        if (active) setSummary(result.summary);
      })
      .catch(() => {
        if (active) setSummary(null);
      });
    return () => {
      active = false;
    };
  }, [market]);

  const shortcuts: Array<{ label: string; destination: DestinationKey; screenKey?: string }> =
    market === "IN"
      ? [
          { label: "Mid-Way", destination: "strategies", screenKey: "trend-continuation" },
          { label: "Strong Swing", destination: "strategies", screenKey: "strong-swing" },
          { label: "Mutual Funds", destination: "portfolio", screenKey: "mutual-funds" },
          { label: "Strategy Tests", destination: "more", screenKey: "strategy-tests" },
          { label: "Screener", destination: "discover", screenKey: "stock-screener" },
          { label: "Ledger", destination: "portfolio", screenKey: "trade-ledger" },
        ]
      : [
          { label: "Strong Swing", destination: "strategies", screenKey: "strong-swing" },
          { label: "Strategy Tests", destination: "more", screenKey: "strategy-tests" },
          { label: "Screener", destination: "discover", screenKey: "stock-screener" },
          { label: "Long-Term", destination: "discover", screenKey: "long-term" },
          { label: "Ledger", destination: "portfolio", screenKey: "trade-ledger" },
        ];

  const pnlPositive = (summary?.overallPnlValue ?? 0) >= 0;

  return (
    <View style={styles.flex}>
      {summary && (
        <View style={styles.wealthWrap}>
          <Card featured onPress={() => { hapticSelection(); onNavigate("portfolio", "trade-ledger"); }}>
            <View style={styles.rowBetween}>
              <View>
                <Text style={styles.eyebrow}>CAPITAL DEPLOYED · {market === "IN" ? "INDIA" : "US"}</Text>
                <Text style={styles.heroAmount} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}>
                  {money(summary.capitalEmployedValue, market)}
                </Text>
              </View>
              <Pill label={`${summary.openCount} OPEN`} tone="gold" />
            </View>
            <View style={styles.wealthStats}>
              <View style={styles.wealthStat}>
                <Text style={styles.statLabel}>OVERALL P&amp;L</Text>
                <Text style={[styles.statValue, pnlPositive ? styles.good : styles.bad]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}>
                  {money(summary.overallPnlValue, market)}
                </Text>
              </View>
              <View style={styles.statDivider} />
              <View style={styles.wealthStat}>
                <Text style={styles.statLabel}>ROI</Text>
                <Text style={[styles.statValue, (summary.roiPct ?? 0) >= 0 ? styles.good : styles.bad]}>
                  {pct(summary.roiPct)}
                </Text>
              </View>
              <View style={styles.statDivider} />
              <View style={styles.wealthStat}>
                <Text style={styles.statLabel}>XIRR</Text>
                <Text style={[styles.statValue, styles.goldValue]}>
                  {pct(summary.xirrPct)}
                </Text>
              </View>
            </View>
          </Card>
        </View>
      )}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.bar}
        contentContainerStyle={styles.row}
      >
        {shortcuts.map((item) => (
          <Pressable
            key={item.label}
            onPress={() => {
              hapticSelection();
              onNavigate(item.destination, item.screenKey);
            }}
            style={({ pressed }) => [styles.shortcut, pressed && styles.shortcutPressed]}
          >
            <Text style={styles.shortcutText}>{item.label} ›</Text>
          </Pressable>
        ))}
      </ScrollView>

      <View style={styles.flex}>
        <ServerCardScreen
          key={`home:${market}`}
          screenKey="home"
          fallbackScreenKey="market"
          title="Executive Desk"
          market={market}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  wealthWrap: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
    backgroundColor: colors.bg,
  },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: spacing.md,
  },
  eyebrow: typography.eyebrow,
  heroAmount: {
    ...typography.heroNumber,
    marginTop: 4,
  },
  wealthStats: {
    flexDirection: "row",
    alignItems: "center",
    paddingTop: spacing.sm + 2,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  wealthStat: {
    flex: 1,
    gap: 3,
  },
  statDivider: {
    width: 1,
    height: 26,
    backgroundColor: colors.border,
    marginHorizontal: spacing.sm,
  },
  statLabel: typography.metricLabel,
  statValue: {
    color: colors.text,
    fontSize: 13.5,
    fontWeight: "800",
    ...tabularNums,
  },
  good: { color: colors.emerald },
  bad: { color: colors.rose },
  goldValue: { color: colors.goldText },
  bar: {
    flexGrow: 0,
    flexShrink: 0,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.bg,
  },
  row: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
    gap: spacing.sm,
  },
  shortcut: {
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  shortcutPressed: {
    backgroundColor: colors.goldBg,
    borderColor: colors.goldBorder,
  },
  shortcutText: {
    color: colors.textSecondary,
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 0.2,
  },
});
