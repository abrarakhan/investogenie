-- Store verified bars scale verdict on corporate_actions via ratio-of-ratios comparison
-- against Yahoo's split-adjusted Close so small bonus ratios (<1.16x) are handled decisively.
alter table public.corporate_actions
  add column if not exists bars_verdict text
    check (bars_verdict in ('UNADJUSTED', 'ADJUSTED', 'AMBIGUOUS')),
  add column if not exists bars_verdict_checked_at timestamptz;
