import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, AppState, ScrollView, StyleSheet, Text, TextInput, View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import * as Notifications from "expo-notifications";
import {
  apiConfigurationError, login, logout, restoreSession, type Market, type MobileUser,
} from "./src/api";
import { AppShell } from "./src/app/AppShell";
import { resolveDeepLink, type DeepLinkTarget } from "./src/app/navigation";
import { BrandCrest } from "./src/design/BrandCrest";
import { LockIcon } from "./src/design/Icons";
import { colors, radius, spacing, typography } from "./src/design/tokens";
import { unlockWithBiometrics } from "./src/deviceSecurity";
import { errorMessage } from "./src/format";
import { Action } from "./src/ui";

export default function App() {
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState("");
  const [user, setUser] = useState<MobileUser | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [market, setMarket] = useState<Market>("IN");
  const [deepLink, setDeepLink] = useState<DeepLinkTarget | null>(null);
  const backgroundedAt = useRef<number | null>(null);
  const unlock = useCallback(async () => setUnlocked(await unlockWithBiometrics()), []);

  const boot = useCallback(() => {
    void restoreSession().then(async (restored) => {
      setUser(restored);
      if (restored) setUnlocked(await unlockWithBiometrics());
      else setUnlocked(true);
    }).catch((cause) => {
      setBootError(errorMessage(cause, "InvestoGenie could not be reached."));
    }).finally(() => setBooting(false));
  }, []);

  useEffect(() => { boot(); }, [boot]);
  const retry = () => { setBooting(true); setBootError(""); boot(); };

  useEffect(() => {
    const response = Notifications.addNotificationResponseReceivedListener((notificationResponse) => {
      const data = notificationResponse.notification.request.content.data as Record<string, unknown> | undefined;
      const target = resolveDeepLink(data);
      if (target.market) setMarket(target.market);
      setDeepLink(target);
    });
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "background") backgroundedAt.current = Date.now();
      if (state === "active" && user && backgroundedAt.current && Date.now() - backgroundedAt.current > 60_000) {
        setUnlocked(false);
        void unlock();
      }
    });
    return () => { response.remove(); appState.remove(); };
  }, [unlock, user]);

  if (booting) {
    return (
      <Centered>
        <BrandCrest size={54} />
        <ActivityIndicator color={colors.gold} style={{ marginTop: 22 }} />
      </Centered>
    );
  }
  if (bootError) {
    return (
      <Centered>
        <BrandCrest size={48} />
        <Text style={[styles.title, { marginTop: 18 }]}>Terminal Offline</Text>
        <Text style={[styles.muted, styles.centerText]}>{bootError}</Text>
        <View style={styles.centerAction}>
          <Action label="Reconnect" onPress={retry} />
        </View>
      </Centered>
    );
  }
  if (user && !unlocked) {
    return (
      <Centered>
        <View style={styles.lockRing}>
          <LockIcon color={colors.goldLight} size={28} />
        </View>
        <Text style={styles.eyebrow}>PRIVATE VAULT</Text>
        <Text style={styles.title}>Session Secured</Text>
        <Text style={[styles.muted, styles.centerText]}>
          Authenticate with biometrics to access your equity desk.
        </Text>
        <View style={styles.centerAction}>
          <Action label="Unlock Terminal" onPress={() => void unlock()} />
        </View>
      </Centered>
    );
  }
  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.safe} edges={["top", "right", "bottom", "left"]}>
        <StatusBar style="light" />
        {user ? (
          <AppShell
            user={user}
            market={market}
            onMarketChange={setMarket}
            deepLink={deepLink}
            onDeepLinkHandled={() => setDeepLink(null)}
            onLogout={() => logout().then(() => {
              setUser(null);
              setMarket("IN");
              setDeepLink(null);
            })}
          />
        ) : (
          <Login onLogin={(next) => { setUser(next); setUnlocked(true); }} />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function Login({ onLogin }: { onLogin: (user: MobileUser) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const configurationError = apiConfigurationError();
  const submit = async () => {
    setBusy(true); setError("");
    try { onLogin(await login(email.trim(), password)); }
    catch (cause) { setError(errorMessage(cause, "Sign in failed")); }
    finally { setBusy(false); }
  };
  return (
    <ScrollView contentContainerStyle={styles.login} keyboardShouldPersistTaps="handled">
      <View style={styles.brandBlock}>
        <BrandCrest size={56} />
        <Text style={styles.brand}>
          INVESTO<Text style={styles.accent}>GENIE</Text>
        </Text>
        <Text style={styles.eyebrow}>PRIVATE EQUITY DESK</Text>
      </View>

      <View style={styles.loginCard}>
        <View style={styles.cardTopAccent} />
        <Text style={styles.cardHeading}>Client Access</Text>
        <Text style={styles.muted}>Sign in with your InvestoGenie credentials.</Text>
        {!!configurationError && <Text style={styles.error}>{configurationError}</Text>}
        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>EMAIL</Text>
          <Field value={email} onChangeText={setEmail} placeholder="client@private.desk" keyboard="email-address" autofill="username" />
        </View>
        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>PASSWORD</Text>
          <Field value={password} onChangeText={setPassword} placeholder="••••••••••••" secure autofill="password" />
        </View>
        {!!error && <Text style={styles.error}>{error}</Text>}
        <View style={{ marginTop: 6 }}>
          <Action label="Enter Terminal" busy={busy} disabled={!!configurationError} onPress={submit} />
        </View>
      </View>

      <Text style={styles.footerNote}>
        Biometric protection &amp; encrypted session storage active.
      </Text>
    </ScrollView>
  );
}

function Field({ value, onChangeText, placeholder, keyboard, secure, autofill }: {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  keyboard?: "email-address" | "decimal-pad";
  secure?: boolean;
  autofill?: "username" | "password";
}) {
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      style={[styles.input, focused && styles.inputFocused]}
      value={value}
      onChangeText={onChangeText}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      placeholder={placeholder}
      placeholderTextColor={colors.textSubtle}
      autoCapitalize="none"
      autoCorrect={false}
      keyboardType={keyboard}
      secureTextEntry={secure}
      textContentType={autofill}
      autoComplete={autofill === "password" ? "current-password" : autofill}
    />
  );
}

const Centered = ({ children }: { children: React.ReactNode }) => (
  <View style={styles.center}>{children}</View>
);

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.bg,
    paddingHorizontal: spacing.xxl,
    gap: spacing.sm,
  },
  centerText: { textAlign: "center", maxWidth: 300 },
  centerAction: { width: "100%", maxWidth: 260, marginTop: spacing.md },
  lockRing: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: colors.goldBg,
    borderWidth: 1,
    borderColor: colors.goldBorder,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: spacing.md,
  },
  login: {
    flexGrow: 1,
    justifyContent: "center",
    padding: spacing.xl,
    gap: spacing.xl,
    backgroundColor: colors.bg,
  },
  brandBlock: {
    alignItems: "center",
    gap: spacing.sm,
  },
  brand: {
    color: colors.text,
    fontSize: 24,
    fontWeight: "800",
    letterSpacing: 4.5,
    marginTop: spacing.xs,
  },
  accent: { color: colors.goldLight },
  eyebrow: typography.eyebrow,
  loginCard: {
    backgroundColor: colors.surface,
    borderColor: colors.borderStrong,
    borderWidth: 1,
    borderRadius: radius.xl,
    padding: spacing.xl,
    gap: spacing.md,
    overflow: "hidden",
  },
  cardTopAccent: {
    position: "absolute",
    top: 0,
    left: 28,
    right: 28,
    height: 1.5,
    backgroundColor: colors.gold,
    opacity: 0.7,
  },
  cardHeading: {
    color: colors.text,
    fontSize: 21,
    fontWeight: "800",
    letterSpacing: -0.3,
  },
  title: { color: colors.text, fontSize: 25, fontWeight: "800", letterSpacing: -0.4 },
  muted: { color: colors.textMuted, fontSize: 13.5, lineHeight: 20 },
  fieldGroup: { gap: 6 },
  fieldLabel: typography.metricLabel,
  input: {
    color: colors.text,
    backgroundColor: colors.surfaceInset,
    borderColor: colors.borderStrong,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: 15,
    height: 52,
    fontSize: 15,
  },
  inputFocused: {
    borderColor: colors.gold,
  },
  error: {
    color: colors.roseText,
    backgroundColor: colors.roseBg,
    borderColor: colors.roseBorder,
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
    overflow: "hidden",
  },
  footerNote: {
    color: colors.textSubtle,
    fontSize: 11,
    textAlign: "center",
    letterSpacing: 0.3,
  },
});
