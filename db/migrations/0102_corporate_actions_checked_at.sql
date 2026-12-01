-- Track per-asset corporate-actions check timestamps to distinguish "no actions" from "never checked"
-- and allow nightly unchecked catch-up plus weekly full-universe refreshes.
alter table public.assets
  add column if not exists corporate_actions_checked_at timestamptz;
