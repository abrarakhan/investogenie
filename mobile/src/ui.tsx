import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { EmptyState } from "./design/EmptyState";
import { MetricTile } from "./design/Metric";
import { colors, radius, spacing, typography } from "./design/tokens";

export function Action({
  label,
  onPress,
  busy = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      style={({ pressed }) => [styles.primary, pressed && styles.primaryPressed, disabled && styles.disabled]}
      onPress={onPress}
      disabled={busy || disabled}
    >
      {busy ? <ActivityIndicator color={colors.goldInk} /> : <Text style={styles.primaryText}>{label}</Text>}
    </Pressable>
  );
}

export function ScreenHead({
  title,
  subtitle,
  eyebrow,
}: {
  title: string;
  subtitle: string;
  eyebrow?: string;
}) {
  return (
    <View style={styles.screenHead}>
      {!!eyebrow && <Text style={styles.eyebrow}>{eyebrow}</Text>}
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.muted}>{subtitle}</Text>
    </View>
  );
}

export function Metric({
  label,
  value,
  positive,
  negative,
  gold,
}: {
  label: string;
  value: string;
  positive?: boolean;
  negative?: boolean;
  gold?: boolean;
}) {
  return (
    <MetricTile
      label={label}
      value={value}
      tone={positive ? "positive" : negative ? "negative" : gold ? "gold" : "neutral"}
    />
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <EmptyState message={children} />;
}

export function Banner({ children }: { children: ReactNode }) {
  return <Text style={styles.errorBanner}>{children}</Text>;
}

const styles = StyleSheet.create({
  primary: {
    backgroundColor: colors.gold,
    borderRadius: radius.md,
    minHeight: 52,
    alignItems: "center",
    justifyContent: "center",
    marginVertical: spacing.xs,
    borderWidth: 1,
    borderColor: colors.goldLight,
  },
  primaryPressed: { opacity: 0.88, transform: [{ scale: 0.99 }] },
  disabled: { opacity: 0.4 },
  primaryText: { color: colors.goldInk, fontSize: 15, fontWeight: "800", letterSpacing: 0.3 },
  screenHead: {
    paddingHorizontal: spacing.lg + 2,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
    gap: 4,
  },
  eyebrow: typography.eyebrow,
  title: typography.screenTitle,
  muted: typography.muted,
  errorBanner: {
    color: colors.roseText,
    backgroundColor: colors.roseBg,
    borderColor: colors.roseBorder,
    borderWidth: 1,
    marginHorizontal: spacing.lg + 2,
    marginBottom: spacing.sm + 2,
    padding: spacing.md,
    borderRadius: radius.md,
    overflow: "hidden",
  },
});
