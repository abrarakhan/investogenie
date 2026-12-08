import { StyleSheet, Text, View } from "react-native";
import { colors, radius, spacing, typography } from "./tokens";

export function MetricTile({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: string;
  tone?: "positive" | "negative" | "warning" | "gold" | "neutral";
}) {
  const valueColor =
    tone === "positive"
      ? colors.emerald
      : tone === "negative"
        ? colors.rose
        : tone === "warning"
          ? colors.amber
          : tone === "gold"
            ? colors.goldText
            : colors.text;
  return (
    <View style={[styles.tile, tone === "gold" && styles.tileGold]}>
      <Text style={styles.label} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{label}</Text>
      <Text style={[styles.value, { color: valueColor }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.72}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    flex: 1,
    minWidth: 0,
    backgroundColor: colors.surfaceInset,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    paddingVertical: spacing.sm + 2,
    paddingHorizontal: spacing.sm + 1,
  },
  tileGold: {
    borderColor: colors.goldBorder,
    backgroundColor: colors.goldBg,
  },
  label: typography.metricLabel,
  value: { ...typography.metricValue, marginTop: 5 },
});
