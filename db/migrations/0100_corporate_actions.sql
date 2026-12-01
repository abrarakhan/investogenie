-- Share-count changes (splits, bonus issues, consolidations) by ex-date.
--
-- share_ratio is the multiplier applied to the share count on the ex-date: 2 = 2:1 split,
-- 1.25 = 5:4 bonus, 0.1 = 1:10 consolidation. An unadjusted price falls to roughly
-- price / share_ratio on that day. Historical-path analytics use these rows to decide whether
-- stored bars before an ex-date are on the old scale and, if so, rescale them. Shared market
-- data: not user-owned, so no user_id.
create table if not exists public.corporate_actions (
  asset_id uuid not null references public.assets(id) on delete cascade,
  ex_date date not null,
  share_ratio numeric not null check (share_ratio > 0 and share_ratio <> 1),
  source text not null,
  fetched_at timestamptz not null default now(),
  primary key (asset_id, ex_date)
);

create index if not exists corporate_actions_ex_date_idx on public.corporate_actions (ex_date);
