import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { getSessionUser } from "@/lib/auth";
import AppShell from "@/components/app/AppShell";
import { getUserSwingSettings } from "@/lib/settings";
import { getEmailPreferences } from "@/lib/email-actions";
import { getUserCredentials, getUserNewsProviders } from "@/lib/credentials-actions";
import { normalizeMarket } from "@/lib/markets";
import { saveSwingSettings, resetSwingSettings, saveBreezeAutoBuySettings, saveAlertPreferences } from "./actions";
import { getBreezeAutoBuySettings } from "@/lib/breeze/autoBuy";
import { getMobileAlertPreferences } from "@/lib/mobileAlertPreferences";
import EmailPreferencesForm from "@/components/settings/EmailPreferencesForm";
import CredentialsForm from "@/components/settings/CredentialsForm";
import InviteForm from "@/components/settings/InviteForm";
import { isAdmin } from "@/lib/authz";
import { listOpenInvitations } from "@/lib/invitations";
import { revokeInvitationAction } from "./invite-actions";

export const dynamic = "force-dynamic";

function Field({
  name, label, value, hint, step = "0.1", min = "0.25", max = "15",
}: {
  name: string; label: string; value: number; hint: string; step?: string; min?: string; max?: string;
}) {
  return (
    <label className="block">
      <span className="text-sm font-medium text-white/80">{label}</span>
      <input
        name={name}
        type="number"
        step={step}
        min={min}
        max={max}
        defaultValue={value}
        className="mt-1 w-full rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-sm outline-none focus:border-[var(--ig-primary)]"
      />
      <span className="mt-1 block text-xs text-white/40">{hint}</span>
    </label>
  );
}

export default async function SettingsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const raw = await searchParams;
  const requestHeaders = await headers();
  const marketParam = Array.isArray(raw.market) ? raw.market[0] : raw.market;
  const breezeParam = Array.isArray(raw.breeze) ? raw.breeze[0] : raw.breeze;
  const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
  const protocol = requestHeaders.get("x-forwarded-proto") ?? (process.env.NODE_ENV === "production" ? "https" : "http");
  const breezeCallbackUrl = host ? `${protocol}://${host}/b` : "/b";
  const market = normalizeMarket(marketParam ?? "in") ?? "IN";
  const s = await getUserSwingSettings();
  const emailPrefs = await getEmailPreferences();
  const [creds, newsProviders, autoBuy, alertPrefs] = await Promise.all([
    getUserCredentials(),
    getUserNewsProviders(),
    getBreezeAutoBuySettings(user.id),
    getMobileAlertPreferences(user.id),
  ]);
  const alertsParam = Array.isArray(raw.alerts) ? raw.alerts[0] : raw.alerts;
  const admin = isAdmin(user);
  const openInvitations = admin ? await listOpenInvitations() : [];

  return (
    <AppShell
      email={user.email ?? ""}
      market={market}
      active="settings"
      title="Settings"
      subtitle="Risk defaults and account-level preferences for the research workspace."
      maxWidth="max-w-3xl"
    >
      <section>
        <h2 className="text-2xl font-bold">Swing risk settings</h2>
        <p className="mt-2 text-sm text-white/50">
          These tune the trade levels (entry/target/stop/trail) computed for every
          stock. Leave them as-is to use the defaults. Changes apply instantly — no
          rescan needed.
        </p>

        <form action={saveSwingSettings} className="mt-8 space-y-6">
          <div className="grid gap-5 sm:grid-cols-3">
            <Field name="stop_atr_mult" label="Stop (× ATR)" value={s.stopAtrMult} hint="Distance of the protective stop from entry. Default 1.5." />
            <Field name="target_rr" label="Target (reward:risk)" value={s.targetRR} hint="Profit target as a multiple of risk. Default 2.0." min="0.5" max="10" />
            <Field name="trail_atr_mult" label="Trailing stop (× ATR)" value={s.trailAtrMult} hint="Chandelier trail distance. Default 3.0." min="0.5" max="15" />
          </div>

          <label className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-4">
            <input type="checkbox" name="include_short" defaultChecked={s.includeShort} className="h-4 w-4" />
            <span>
              <span className="block text-sm font-medium">Include short / sell-side setups</span>
              <span className="block text-xs text-white/40">Show breakdown setups alongside buy breakouts in advanced engine views.</span>
            </span>
          </label>

          <div className="flex items-center gap-3">
            <button type="submit" className="rounded-lg bg-gradient-to-r from-[var(--ig-primary)] to-[var(--ig-accent)] px-5 py-2.5 text-sm font-semibold text-black">
              Save settings
            </button>
          </div>
        </form>

        <form action={resetSwingSettings} className="mt-4">
          <button type="submit" className="text-xs text-white/40 hover:text-rose-400">
            Reset to defaults
          </button>
        </form>
      </section>

      <section className="mt-12 border-t border-white/10 pt-12">
        <h2 className="text-2xl font-bold">Strategy &amp; Tactical Radar notifications</h2>
        <p className="mt-2 text-sm text-white/50">
          Choose which strategies send browser and mobile push alerts when a new top entry-enabled trigger appears.
        </p>
        {alertsParam === "saved" && (
          <p className="mt-3 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
            Notification preferences saved.
          </p>
        )}
        <form action={saveAlertPreferences} className="mt-6 space-y-4 rounded-xl border border-white/10 bg-white/[0.03] p-5">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="tactical_radar_new" defaultChecked={alertPrefs.tacticalRadarNew} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">Tactical Radar · New setups</span>
                <span className="block text-xs text-white/45">Alert when a new stock enters Near-Trigger, Pullback, or Snapback buckets.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="strong_swing_ready" defaultChecked={alertPrefs.executionReady && alertPrefs.strongSwingReady} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">Strong Swing · Top Execution Ready</span>
                <span className="block text-xs text-white/45">Alert when a Strong Swing candidate passes all execution gates.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="momentum_v2_ready" defaultChecked={alertPrefs.executionReady && alertPrefs.momentumV2Ready} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">Momentum Ignition / V2 · Top Ready</span>
                <span className="block text-xs text-white/45">Alert when a Momentum Ignition or V2 trigger becomes ready.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="trend_continuation_ready" defaultChecked={alertPrefs.executionReady && alertPrefs.trendContinuationReady} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">Trend Continuation · Top Ready</span>
                <span className="block text-xs text-white/45">Alert when a Trend Continuation breakout confirms live.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="midway_setups" defaultChecked={alertPrefs.midwaySetups} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">Mid-Way Setups</span>
                <span className="block text-xs text-white/45">Stage-2 Impulse, EP Rebound, 3D Stair-Step, and VDU Pause qualifications.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="ledger_risk_alerts" defaultChecked={alertPrefs.ledgerRiskAlerts} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">Open-Trade Stop &amp; Exit Alerts</span>
                <span className="block text-xs text-white/45">Alert when an open ledger trade triggers a stop or revised plan action.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="news_high_impact" defaultChecked={alertPrefs.newsHighImpact} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">High-Impact News</span>
                <span className="block text-xs text-white/45">Material adverse news flagged for tracked or open-trade stocks.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-white/10 bg-black/30 p-3">
              <input type="checkbox" name="quiet_hours_enabled" defaultChecked={alertPrefs.quietHoursEnabled} className="mt-1 h-4 w-4" />
              <span>
                <span className="block text-sm font-semibold">Quiet Hours (after market close)</span>
                <span className="block text-xs text-white/45">Mute non-critical alerts outside active market sessions.</span>
              </span>
            </label>
          </div>
          <button type="submit" className="rounded-lg bg-gradient-to-r from-[var(--ig-primary)] to-[var(--ig-accent)] px-5 py-2.5 text-sm font-semibold text-black">
            Save notification preferences
          </button>
        </form>
      </section>

      <section className="mt-12 border-t border-white/10 pt-12">
        <h2 className="text-2xl font-bold">Breeze automatic buying</h2>
        <p className="mt-2 text-sm text-white/50">Optional real-money NSE cash limit orders. Disabled by default. Market orders, selling, derivatives, and automatic rebalancing are not permitted.</p>
        <form action={saveBreezeAutoBuySettings} className="mt-6 space-y-5 rounded-xl border border-rose-400/20 bg-rose-400/[0.04] p-5">
          <label className="flex items-center gap-3"><input type="checkbox" name="enabled" defaultChecked={autoBuy.enabled} /><span className="font-semibold">Enable automatic live buying</span></label>
          <div className="grid gap-4 sm:grid-cols-2"><label className="text-sm"><input className="mr-2" type="checkbox" name="strong_swing_enabled" defaultChecked={autoBuy.strongSwingEnabled} />Strong Swing Execution Ready</label><label className="text-sm"><input className="mr-2" type="checkbox" name="adaptive_allocation_enabled" defaultChecked={autoBuy.adaptiveAllocationEnabled} />Adaptive Allocation saved strategies</label></div>
          <div className="grid gap-4 sm:grid-cols-2"><Field name="daily_budget" label="Maximum daily spend (₹)" value={autoBuy.dailyBudget} hint="Hard cap across both engines." step="1" min="0" max="10000000" /><Field name="max_order_value" label="Maximum per order (₹)" value={autoBuy.maxOrderValue} hint="Each order must stay below this value." step="1" min="0" max="10000000" /><Field name="max_orders_per_day" label="Maximum orders per day" value={autoBuy.maxOrdersPerDay} hint="Hard combined order count cap." step="1" min="1" max="20" /><Field name="limit_buffer_bps" label="Limit buffer (bps)" value={autoBuy.limitBufferBps} hint="Added above fresh best ask; maximum 100 bps." step="1" min="0" max="100" /></div>
          <label className="flex items-start gap-3 text-sm text-white/65"><input className="mt-1" type="checkbox" name="acknowledge_live_orders" /><span>I understand this can submit real-money orders without another confirmation and that orders may fill partially or not at all.</span></label>
          <button className="rounded-lg bg-rose-300 px-5 py-2.5 text-sm font-bold text-black">Save automatic-buy controls</button>
        </form>
      </section>

      <section className="mt-12 border-t border-white/10 pt-12">
        <h2 className="text-2xl font-bold">Email digest</h2>
        <p className="mt-2 text-sm text-white/50">
          Receive a daily morning email with the top 5 stocks from Strong Swing
          and probability screens, with full details on each.
        </p>
        <EmailPreferencesForm initialPrefs={emailPrefs} userEmail={user.email || ""} />
      </section>

      <section className="mt-12 border-t border-white/10 pt-12">
        <h2 className="text-2xl font-bold">Secured credentials</h2>
        <p className="mt-2 text-sm text-white/50">
          Store your email and API keys securely. All credentials are encrypted with AES-256-GCM
          before storage in the database.
        </p>
        <div className="mt-8">
          <CredentialsForm initialCreds={creds} initialNewsProviders={newsProviders} breezeStatus={breezeParam} breezeCallbackUrl={breezeCallbackUrl} />
        </div>
      </section>

      {admin && (
        <section className="mt-12 border-t border-white/10 pt-12">
          <h2 className="text-2xl font-bold">Invite users</h2>
          <p className="mt-2 text-sm text-white/50">
            Send an invitation email to create a user account with a temporary password — they will
            be prompted to set their own password on first sign-in. Users can also create an account
            directly from the sign-in page. New accounts are ordinary users: they keep their own
            ledger, holdings and keys, and cannot run shared operations or use the deployment&apos;s
            AI and news keys.
          </p>
          <InviteForm />
          {openInvitations.length > 0 && (
            <ul className="mt-6 divide-y divide-white/10 rounded-lg border border-white/10 text-sm">
              {openInvitations.map((invite) => (
                <li key={invite.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="text-white/70">
                    {invite.email ?? "Any email"} · expires {new Date(invite.expiresAt).toLocaleString("en-IN")}
                  </span>
                  <form action={revokeInvitationAction}>
                    <input type="hidden" name="id" value={invite.id} />
                    <button type="submit" className="text-xs text-rose-300 underline">Revoke</button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </AppShell>
  );
}
