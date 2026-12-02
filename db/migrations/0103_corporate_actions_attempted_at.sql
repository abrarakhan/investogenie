alter table public.assets
  add column if not exists corporate_actions_attempted_at timestamptz;
