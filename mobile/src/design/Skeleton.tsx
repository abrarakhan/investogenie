import { useEffect, useState } from "react";
import { Animated, StyleSheet, View } from "react-native";
import { colors, radius, spacing } from "./tokens";

export function CardListSkeleton({ count = 4 }: { count?: number }) {
  const [opacity] = useState(() => new Animated.Value(0.35));

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.85, duration: 750, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.35, duration: 750, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);

  return (
    <View style={styles.list}>
      {Array.from({ length: count }).map((_, index) => (
        <Animated.View key={index} style={[styles.card, { opacity }]}>
          <View style={styles.rowBetween}>
            <View style={styles.titleBlock}>
              <View style={[styles.bar, styles.titleBar]} />
              <View style={[styles.bar, styles.subBar]} />
            </View>
            <View style={styles.pill} />
          </View>
          <View style={styles.metricRow}>
            <View style={styles.metricBox} />
            <View style={styles.metricBox} />
            <View style={styles.metricBox} />
          </View>
        </Animated.View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { padding: spacing.lg, gap: spacing.md },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing.lg,
    gap: spacing.md,
  },
  rowBetween: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10 },
  titleBlock: { flex: 1, gap: 6 },
  bar: { backgroundColor: colors.surfaceRaised, borderRadius: 4 },
  titleBar: { height: 18, width: "42%" },
  subBar: { height: 11, width: "68%" },
  pill: { height: 24, width: 68, borderRadius: radius.pill, backgroundColor: colors.surfaceRaised },
  metricRow: { flexDirection: "row", gap: spacing.sm },
  metricBox: { flex: 1, height: 52, borderRadius: radius.md, backgroundColor: colors.surfaceInset },
});
