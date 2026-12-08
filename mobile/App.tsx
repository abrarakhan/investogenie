import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, AppState, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import * as Notifications from "expo-notifications";
import {
  apiConfigurationError, changePassword, login, logout, restoreSession, signup,
  type Market, type MobileUser,
} from "./src/api";
import { AppShell } from "./src/app/AppShell";
import { resolveDeepLink, type DeepLinkTarget } from "./src/app/navigation";
import { BrandCrest } from "./src/design/BrandCrest";
import { LockIcon } from "./src/design/Icons";
import { colors, hapticSelection, radius, spacing, typography } from "./src/design/tokens";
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

  const signOut = () => logout().then(() => {
    setUser(null);
    setMarket("IN");
    setDeepLink(null);
  });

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
        {!user ? (
          <AuthScreen onAuth={(next) => { setUser(next); setUnlocked(true); }} />
        ) : user.mustChangePassword ? (
          <ChangePasswordScreen
            user={user}
            onChanged={(updated) => setUser(updated)}
            onSignOut={() => { void signOut(); }}
          />
        ) : (
          <AppShell
            user={user}
            market={market}
            onMarketChange={setMarket}
            deepLink={deepLink}
            onDeepLinkHandled={() => setDeepLink(null)}
            onLogout={signOut}
          />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function AuthScreen({ onAuth }: { onAuth: (user: MobileUser) => void }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const configurationError = apiConfigurationError();

  const switchMode = (next: "signin" | "signup") => {
    if (next !== mode) {
      hapticSelection();
      setMode(next);
      setError("");
      setPassword("");
      setConfirmPassword("");
    }
  };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (mode === "signup") {
        if (password.length < 8) {
          setError("Password must be at least 8 characters.");
          return;
        }
        if (password !== confirmPassword) {
          setError("The two passwords do not match.");
          return;
        }
        onAuth(await signup(email.trim(), password, confirmPassword));
      } else {
        onAuth(await login(email.trim(), password));
      }
    } catch (cause) {
      setError(errorMessage(cause, mode === "signup" ? "Could not create account" : "Sign in failed"));
    } finally {
      setBusy(false);
    }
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
        <View style={styles.modeSwitch}>
          {(["signin", "signup"] as const).map((item) => {
            const active = mode === item;
            return (
              <Pressable
                key={item}
                onPress={() => switchMode(item)}
                style={[styles.modeBtn, active && styles.modeBtnActive]}
              >
                <Text style={active ? styles.modeTextActive : styles.modeText}>
                  {item === "signin" ? "Sign in" : "Create account"}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={styles.cardHeading}>
          {mode === "signin" ? "Client Access" : "Open Private Desk"}
        </Text>
        <Text style={styles.muted}>
          {mode === "signin"
            ? "Sign in with your InvestoGenie credentials."
            : "Create your account with an 8+ character password."}
        </Text>
        {!!configurationError && <Text style={styles.error}>{configurationError}</Text>}
        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>EMAIL</Text>
          <Field value={email} onChangeText={setEmail} placeholder="client@private.desk" keyboard="email-address" autofill="username" />
        </View>
        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>PASSWORD</Text>
          <Field
            value={password}
            onChangeText={setPassword}
            placeholder={mode === "signup" ? "At least 8 characters" : "••••••••••••"}
            secure
            autofill={mode === "signup" ? "newPassword" : "password"}
          />
        </View>
        {mode === "signup" && (
          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>CONFIRM PASSWORD</Text>
            <Field
              value={confirmPassword}
              onChangeText={setConfirmPassword}
              placeholder="Re-enter password"
              secure
              autofill="newPassword"
            />
          </View>
        )}
        {!!error && <Text style={styles.error}>{error}</Text>}
        <View style={{ marginTop: 6 }}>
          <Action
            label={mode === "signin" ? "Enter Terminal" : "Create Account"}
            busy={busy}
            disabled={!!configurationError}
            onPress={submit}
          />
        </View>
      </View>

      <Text style={styles.footerNote}>
        Biometric protection &amp; encrypted session storage active.
      </Text>
    </ScrollView>
  );
}

function ChangePasswordScreen({
  user,
  onChanged,
  onSignOut,
}: {
  user: MobileUser;
  onChanged: (user: MobileUser) => void;
  onSignOut: () => void;
}) {
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError("");
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      onChanged(await changePassword(password, confirmPassword));
    } catch (cause) {
      setError(errorMessage(cause, "Could not update password"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.login} keyboardShouldPersistTaps="handled">
      <View style={styles.brandBlock}>
        <BrandCrest size={52} />
        <Text style={styles.eyebrow}>FIRST SIGN-IN</Text>
      </View>
      <View style={styles.loginCard}>
        <View style={styles.cardTopAccent} />
        <Text style={styles.cardHeading}>Set Your Password</Text>
        <Text style={styles.muted}>
          Signed in as {user.email} with a temporary password. Choose a permanent password to continue.
        </Text>
        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>NEW PASSWORD</Text>
          <Field value={password} onChangeText={setPassword} placeholder="At least 8 characters" secure autofill="newPassword" />
        </View>
        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>CONFIRM NEW PASSWORD</Text>
          <Field value={confirmPassword} onChangeText={setConfirmPassword} placeholder="Re-enter password" secure autofill="newPassword" />
        </View>
        {!!error && <Text style={styles.error}>{error}</Text>}
        <View style={{ marginTop: 6 }}>
          <Action label="Save Password & Enter" busy={busy} onPress={submit} />
        </View>
        <Pressable onPress={onSignOut} style={styles.signOutLink}>
          <Text style={styles.signOutText}>Sign out</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

function Field({ value, onChangeText, placeholder, keyboard, secure, autofill }: {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  keyboard?: "email-address" | "decimal-pad";
  secure?: boolean;
  autofill?: "username" | "password" | "newPassword";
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
      autoComplete={autofill === "password" ? "current-password" : autofill === "newPassword" ? "new-password" : autofill}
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
  modeSwitch: {
    flexDirection: "row",
    backgroundColor: colors.surfaceInset,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.pill,
    padding: 3,
    gap: 4,
  },
  modeBtn: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: radius.pill,
    alignItems: "center",
  },
  modeBtnActive: {
    backgroundColor: colors.goldBg,
    borderWidth: 1,
    borderColor: colors.goldBorder,
  },
  modeText: { color: colors.textMuted, fontSize: 12.5, fontWeight: "700" },
  modeTextActive: { color: colors.goldLight, fontSize: 12.5, fontWeight: "800" },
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
  signOutLink: { alignItems: "center", paddingTop: 4 },
  signOutText: { color: colors.textMuted, fontSize: 12.5, textDecorationLine: "underline" },
  footerNote: {
    color: colors.textSubtle,
    fontSize: 11,
    textAlign: "center",
    letterSpacing: 0.3,
  },
});
