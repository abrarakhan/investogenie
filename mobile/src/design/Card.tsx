import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { colors, radius, spacing } from "./tokens";

export function Card({
  children,
  onPress,
  featured = false,
  style,
}: {
  children: ReactNode;
  onPress?: () => void;
  featured?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const baseStyle = [styles.card, featured && styles.featured, style];
  if (onPress) {
    return (
      <Pressable
        onPress={onPress}
        style={({ pressed }) => [...baseStyle, pressed && styles.pressed]}
      >
        {featured && <View style={styles.goldAccentBar} />}
        {children}
      </Pressable>
    );
  }
  return (
    <View style={baseStyle}>
      {featured && <View style={styles.goldAccentBar} />}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing.lg,
    gap: spacing.md,
    overflow: "hidden",
  },
  featured: {
    borderColor: colors.goldBorder,
    backgroundColor: colors.surfaceRaised,
  },
  goldAccentBar: {
    position: "absolute",
    top: 0,
    left: 20,
    right: 20,
    height: 1.5,
    backgroundColor: colors.gold,
    opacity: 0.75,
  },
  pressed: {
    backgroundColor: colors.surfaceRaised,
    borderColor: colors.goldBorder,
  },
});
