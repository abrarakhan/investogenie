import { useCallback, useEffect, useState } from "react";
import { FlatList, Linking, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { getNewsSwing, type Market, type NewsSwingCandidate } from "../api";
import { Card } from "../design/Card";
import { Pill, type PillTone } from "../design/Pill";
import { CardListSkeleton } from "../design/Skeleton";
import { colors, spacing, typography } from "../design/tokens";
import { errorMessage, money } from "../format";
import { Banner, Empty, Metric, ScreenHead } from "../ui";

function stateTone(state: NewsSwingCandidate["state"]): PillTone {
  if (state === "FAVORED") return "positive";
  if (state === "RISK_OFF") return "negative";
  if (state === "CAUTION") return "warning";
  return "neutral";
}

export default function NewsSwing({ market }: { market: Market }) {
  const [rows, setRows] = useState<NewsSwingCandidate[]>([]);
  const [refreshing, setRefreshing] = useState(true);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState({ articles: 0, impacts: 0, fetchedAt: null as string | null });

  const apply = (result: Awaited<ReturnType<typeof getNewsSwing>>) => {
    setRows(result.candidates);
    setSummary({ articles: result.articleCount, impacts: result.impactCount, fetchedAt: result.lastFetchedAt });
  };

  const load = useCallback(async () => {
    setRefreshing(true);
    setError("");
    try { apply(await getNewsSwing(market)); }
    catch (cause) { setError(errorMessage(cause, "Could not load News & AI Swing")); }
    finally { setRefreshing(false); }
  }, [market]);

  useEffect(() => {
    let active = true;
    getNewsSwing(market)
      .then((result) => { if (active) apply(result); })
      .catch((cause) => { if (active) setError(errorMessage(cause, "Could not load News & AI Swing")); })
      .finally(() => { if (active) setRefreshing(false); });
    return () => { active = false; };
  }, [market]);

  useEffect(() => {
    const timer = setInterval(load, 300_000);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <View style={styles.flex}>
      <ScreenHead
        eyebrow="INTELLIGENCE DESK"
        title="News & AI Swing"
        subtitle="Strong Swing setups ranked with live catalyst and sentiment impact."
      />
      <Text style={styles.summary}>
        {summary.articles} articles · {summary.impacts} impacts ·{" "}
        {summary.fetchedAt ? `synced ${new Date(summary.fetchedAt).toLocaleString()}` : "awaiting news sync"}
      </Text>
      {!!error && <Banner>{error}</Banner>}
      {refreshing && !rows.length ? (
        <CardListSkeleton count={3} />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(item) => item.assetId}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={load} tintColor={colors.gold} />}
          contentContainerStyle={styles.list}
          ListEmptyComponent={!refreshing ? <Empty>No News &amp; AI candidates available.</Empty> : null}
          renderItem={({ item, index }) => (
            <Card featured={item.state === "FAVORED"}>
              <View style={styles.row}>
                <View style={styles.flex}>
                  <Text style={styles.ticker}>#{index + 1} {item.ticker}</Text>
                  <Text style={styles.meta}>
                    Strong rank #{item.strongSwingRank} · {item.status.replaceAll("_", " ")}
                  </Text>
                </View>
                <Pill label={item.state.replaceAll("_", " ")} tone={stateTone(item.state)} compact />
              </View>
              <View style={styles.metrics}>
                <Metric label="TECHNICAL" value={item.technicalScore.toFixed(1)} />
                <Metric
                  label="NEWS"
                  value={`${item.newsAdjustment >= 0 ? "+" : ""}${item.newsAdjustment.toFixed(1)}`}
                  positive={item.newsAdjustment > 0}
                  negative={item.newsAdjustment < 0}
                />
                <Metric label="COMBINED" value={item.combinedScore.toFixed(1)} gold />
              </View>
              <View style={styles.metrics}>
                <Metric label="ENTRY" value={money(item.strongEntry, market)} />
                <Metric label="TARGET" value={money(item.strongTarget, market)} positive />
                <Metric label="STOP" value={money(item.strongStop, market)} negative />
              </View>
              {item.news.slice(0, 3).map((evidence) => (
                <Pressable
                  key={`${evidence.articleId}:${evidence.direction}`}
                  onPress={() => void Linking.openURL(evidence.url)}
                  style={styles.evidence}
                >
                  <Text
                    style={
                      evidence.direction === "POSITIVE"
                        ? styles.good
                        : evidence.direction === "NEGATIVE"
                          ? styles.bad
                          : styles.meta
                    }
                  >
                    {evidence.direction} · {evidence.sourceName ?? "Source"}
                  </Text>
                  <Text numberOfLines={2} style={styles.evidenceTitle}>{evidence.title}</Text>
                  <Text numberOfLines={2} style={styles.meta}>{evidence.rationale}</Text>
                </Pressable>
              ))}
            </Card>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  summary: { ...typography.caption, paddingHorizontal: spacing.lg + 2, paddingBottom: spacing.sm },
  list: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxl },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10 },
  ticker: typography.ticker,
  meta: { color: colors.textMuted, fontSize: 12, marginTop: 3 },
  metrics: { flexDirection: "row", gap: spacing.sm },
  good: { color: colors.emerald, fontSize: 11, fontWeight: "800" },
  bad: { color: colors.rose, fontSize: 11, fontWeight: "800" },
  evidence: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10, gap: 3 },
  evidenceTitle: { color: colors.text, fontSize: 13, fontWeight: "700" },
});
