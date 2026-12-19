-- Add STAGE2_COIL early pre-ignition Mid-Way variant so Trend Continuation
-- surfaces tight Stage-2 bases before the breakout run exhausts.

alter table public.trend_continuation_signals
  drop constraint if exists trend_continuation_signals_setup_variant_check;

alter table public.trend_continuation_signals
  add constraint trend_continuation_signals_setup_variant_check
  check (
    setup_variant is null
    or setup_variant in ('STAGE2_IMPULSE', 'STAGE2_COIL', 'EP_REBOUND', 'STAIR_STEP')
  );
