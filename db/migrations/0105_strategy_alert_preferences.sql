-- Per-strategy top-trigger notification toggles + Tactical Radar alerts.

alter table public.mobile_alert_preferences
  add column if not exists strong_swing_ready boolean not null default true,
  add column if not exists momentum_v2_ready boolean not null default true,
  add column if not exists trend_continuation_ready boolean not null default true,
  add column if not exists tactical_radar_new boolean not null default true;

alter table public.mobile_candidate_alert_state
  drop constraint if exists mobile_candidate_alert_state_engine_check;
alter table public.mobile_candidate_alert_state
  add constraint mobile_candidate_alert_state_engine_check
  check (engine in ('STRONG_SWING', 'MOMENTUM_IGNITION', 'MOMENTUM_IGNITION_V2', 'TREND_CONTINUATION', 'TACTICAL_RADAR'));

alter table public.candidate_signal_observations
  drop constraint if exists candidate_signal_observations_engine_check;
alter table public.candidate_signal_observations
  add constraint candidate_signal_observations_engine_check
  check (engine in ('STRONG_SWING', 'MOMENTUM_IGNITION', 'MOMENTUM_IGNITION_V2', 'TREND_CONTINUATION', 'TACTICAL_RADAR'));

alter table public.browser_notification_events
  drop constraint if exists browser_notification_events_kind_check;
alter table public.browser_notification_events
  add constraint browser_notification_events_kind_check
  check (
    kind in (
      'CANDIDATE_READY',
      'CANDIDATE_WATCH',
      'TRADE_ACTION',
      'ORDER_UPDATE',
      'NEWS_RISK',
      'TRADE_RECOVERY',
      'TACTICAL_RADAR'
    )
  );
