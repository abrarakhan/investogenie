import * as Haptics from "expo-haptics";
import type { TextStyle } from "react-native";

/**
 * InvestoGenie Private Wealth Design System — Obsidian & Champagne Gold.
 *
 * Crafted for high-conviction equity investors:
 * - Deep matte obsidian surfaces with warm ivory/platinum typography.
 * - Brushed champagne gold reserved for brand presence, active focus, and hero wealth cues.
 * - Jade emerald strictly for positive performance / confirmed gates.
 * - Burnished amber for waiting / caution / cached state.
 * - Crimson ruby strictly for risk / invalidation / negative P&L.
 */
export const colors = {
  // Obsidian surface hierarchy
  bg: "#050608",
  surface: "#0B0D12",
  surfaceRaised: "#12151E",
  surfaceInset: "#07090D",
  surfaceGlass: "rgba(18, 21, 30, 0.92)",

  // Hairline borders & bevels
  border: "#1A1D26",
  borderStrong: "#282C38",
  borderSubtle: "#13161E",

  // Warm ivory & platinum typography
  text: "#F5F2EB",
  textSecondary: "#C8C3B8",
  textMuted: "#848078",
  textSubtle: "#5A5750",

  // Brushed Champagne Gold (primary luxury accent)
  gold: "#D4AF37",
  goldLight: "#F2D680",
  goldText: "#F0D588",
  goldBg: "#1C1609",
  goldBorder: "#6B5420",
  goldHairline: "rgba(212, 175, 55, 0.28)",
  goldInk: "#090704",

  // Jade Emerald (gains / confirmed)
  emerald: "#2DD4A8",
  emeraldText: "#7CECD0",
  emeraldBg: "#0A241E",
  emeraldBorder: "#1D6E59",
  emeraldInk: "#04110D",

  // Burnished Amber (waiting / caution)
  amber: "#E5A93B",
  amberBg: "#261D0B",
  amberBorder: "#785718",

  // Crimson Ruby (risk / negative)
  rose: "#E85D75",
  roseText: "#F9B4C0",
  roseBg: "#2B0F17",
  roseBorder: "#85243A",

  // Royal Amethyst (research / context)
  violet: "#A78BFA",
  violetText: "#DDD6FE",
  violetBg: "#1A142B",
  violetBorder: "#533B96",

  // Interactive links in warm champagne
  link: "#E6C76E",
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 28,
} as const;

export const radius = {
  sm: 8,
  md: 12,
  lg: 18,
  xl: 24,
  pill: 999,
} as const;

export const tabularNums: TextStyle = {
  fontVariant: ["tabular-nums"],
};

export const typography = {
  eyebrow: {
    color: colors.goldText,
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 2.2,
    textTransform: "uppercase",
  } as TextStyle,
  screenTitle: {
    color: colors.text,
    fontSize: 26,
    fontWeight: "800",
    letterSpacing: -0.5,
  } as TextStyle,
  sectionTitle: {
    color: colors.text,
    fontSize: 16,
    fontWeight: "800",
    letterSpacing: -0.2,
  } as TextStyle,
  ticker: {
    color: colors.text,
    fontSize: 18,
    fontWeight: "800",
    letterSpacing: 0.4,
  } as TextStyle,
  detailTicker: {
    color: colors.text,
    fontSize: 32,
    fontWeight: "800",
    letterSpacing: -0.4,
  } as TextStyle,
  heroNumber: {
    color: colors.text,
    fontSize: 28,
    fontWeight: "800",
    letterSpacing: -0.6,
    ...tabularNums,
  } as TextStyle,
  body: { color: colors.textSecondary, fontSize: 14, lineHeight: 20 } as TextStyle,
  muted: { color: colors.textMuted, fontSize: 13, lineHeight: 19 } as TextStyle,
  caption: { color: colors.textSubtle, fontSize: 11, fontWeight: "700", letterSpacing: 0.2 } as TextStyle,
  metricLabel: {
    color: colors.textSubtle,
    fontSize: 9.5,
    fontWeight: "800",
    letterSpacing: 1.0,
    textTransform: "uppercase",
  } as TextStyle,
  metricValue: {
    color: colors.text,
    fontSize: 15,
    fontWeight: "800",
    ...tabularNums,
  } as TextStyle,
} as const;

export function hapticSelection(): void {
  void Haptics.selectionAsync().catch(() => undefined);
}

export function hapticSuccess(): void {
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
}

export function hapticWarning(): void {
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
}
