import Svg, { Circle, Line, Path, Rect } from "react-native-svg";
import type { DestinationKey } from "../app/navigation";

export function TabIcon({
  name,
  color,
  size = 20,
}: {
  name: DestinationKey;
  color: string;
  size?: number;
}) {
  const stroke = { stroke: color, strokeWidth: 1.75, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, fill: "none" };
  switch (name) {
    case "home":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x="3.5" y="3.5" width="7" height="7" rx="1.5" {...stroke} />
          <Rect x="13.5" y="3.5" width="7" height="7" rx="1.5" {...stroke} />
          <Rect x="3.5" y="13.5" width="7" height="7" rx="1.5" {...stroke} />
          <Rect x="13.5" y="13.5" width="7" height="7" rx="1.5" {...stroke} />
        </Svg>
      );
    case "discover":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx="11" cy="11" r="7" {...stroke} />
          <Line x1="16.5" y1="16.5" x2="20.5" y2="20.5" {...stroke} />
        </Svg>
      );
    case "strategies":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M4 17 L9.5 11.5 L13.5 14.5 L20 7" {...stroke} />
          <Path d="M15.5 7 H20 V11.5" {...stroke} />
        </Svg>
      );
    case "portfolio":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x="3.5" y="6.5" width="17" height="13" rx="2" {...stroke} />
          <Path d="M8.5 6.5 V5 A1.5 1.5 0 0 1 10 3.5 H14 A1.5 1.5 0 0 1 15.5 5 V6.5" {...stroke} />
          <Line x1="3.5" y1="12" x2="20.5" y2="12" {...stroke} />
        </Svg>
      );
    case "more":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M12 3.5 L19 6.5 V12 C19 16.5 16 19.5 12 21 C8 19.5 5 16.5 5 12 V6.5 Z" {...stroke} />
          <Circle cx="12" cy="11.5" r="1.5" fill={color} />
        </Svg>
      );
  }
}

export function LockIcon({ color, size = 26 }: { color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Rect x="5" y="11" width="14" height="9.5" rx="2.2" fill="none" stroke={color} strokeWidth="1.8" />
      <Path d="M8 11 V7.5 A4 4 0 0 1 16 7.5 V11" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
      <Circle cx="12" cy="15.5" r="1.3" fill={color} />
    </Svg>
  );
}
