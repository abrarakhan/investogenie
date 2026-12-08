import Svg, { Defs, LinearGradient, Path, Polygon, Stop } from "react-native-svg";

/** Architectural champagne-gold diamond crest with ascending equity vector. */
export function BrandCrest({ size = 28 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      <Defs>
        <LinearGradient id="igGold" x1="0%" y1="0%" x2="100%" y2="100%">
          <Stop offset="0%" stopColor="#F5DC8B" />
          <Stop offset="50%" stopColor="#D4AF37" />
          <Stop offset="100%" stopColor="#8F6E22" />
        </LinearGradient>
        <LinearGradient id="igInner" x1="0%" y1="100%" x2="100%" y2="0%">
          <Stop offset="0%" stopColor="#B08A2E" />
          <Stop offset="100%" stopColor="#F7E5A3" />
        </LinearGradient>
      </Defs>
      <Polygon
        points="32,4 58,20 58,44 32,60 6,44 6,20"
        fill="#0B0D12"
        stroke="url(#igGold)"
        strokeWidth="2.4"
      />
      <Polygon
        points="32,10 52,22.5 52,41.5 32,54 12,41.5 12,22.5"
        fill="none"
        stroke="rgba(212,175,55,0.28)"
        strokeWidth="1"
      />
      <Path
        d="M19 40 L27 31 L34 36 L45 22"
        fill="none"
        stroke="url(#igInner)"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M38 22 H45 V29"
        fill="none"
        stroke="url(#igInner)"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
