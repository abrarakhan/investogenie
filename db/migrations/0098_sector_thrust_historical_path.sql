-- Store stock-specific historical path profiles on Sector Thrust leader & catch-up members.
alter table public.sector_thrust_members
  add column if not exists historical_path jsonb;
