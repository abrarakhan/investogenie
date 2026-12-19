create table if not exists public.trade_review_alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market text not null check (market in ('IN','US')),
  asset_id uuid not null references public.assets(id),
  engine text not null,
  status text not null,
  captured_at timestamptz not null default now(),
  session_date date not null,
  evidence jsonb not null default '{}'::jsonb,
  legacy_browser_id bigint unique,
  unique (user_id,id)
);
create index if not exists trade_review_alerts_lookup_idx
  on public.trade_review_alerts(user_id, market, asset_id, session_date, captured_at desc);

create table if not exists public.trade_review_fills (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  asset_id uuid references public.assets(id),
  broker_key text not null,
  exchange text not null,
  stock_code text not null,
  order_id text,
  trade_id text,
  side text not null check (side in ('BUY','SELL')),
  trade_date date,
  quantity numeric not null check (quantity > 0),
  reported_amount numeric not null check (reported_amount > 0),
  amount_field text,
  brokerage text,
  taxes text,
  broker_time text,
  executed_at timestamptz,
  first_seen_at timestamptz not null,
  unique (user_id,broker_key),
  unique (user_id,id)
);
create index if not exists trade_review_fills_lookup_idx
  on public.trade_review_fills(user_id, trade_date desc, id desc);

create table if not exists public.trade_review_links (
  user_id uuid not null references public.users(id) on delete cascade,
  fill_id uuid not null,
  alert_id uuid not null,
  linked_at timestamptz not null default now(),
  match_kind text not null default 'CONFIRMED' check (match_kind in ('CONFIRMED','TIME_MATCH','DISMISSED')),
  primary key (user_id,fill_id),
  foreign key (user_id,fill_id) references public.trade_review_fills(user_id,id) on delete cascade,
  foreign key (user_id,alert_id) references public.trade_review_alerts(user_id,id) on delete cascade
);
create index if not exists trade_review_links_alert_idx on public.trade_review_links(user_id,alert_id);

alter table public.browser_notification_events
  add column if not exists trade_review_alert_id uuid references public.trade_review_alerts(id) on delete set null;
alter table public.mobile_notification_log
  add column if not exists trade_review_alert_id uuid references public.trade_review_alerts(id) on delete set null;

do $$
declare relation text;
begin
  foreach relation in array array['trade_review_alerts','trade_review_fills','trade_review_links'] loop
    execute format('alter table public.%I enable row level security', relation);
    execute format('drop policy if exists trade_review_read on public.%I', relation);
    execute format(
      'create policy trade_review_read on public.%I for select to investogenie_web
       using (current_setting(''investogenie.worker'', true) = ''on''
         or user_id = nullif(current_setting(''investogenie.user_id'', true), '''')::uuid)', relation);
    execute format('drop policy if exists trade_review_worker_insert on public.%I', relation);
    execute format(
      'create policy trade_review_worker_insert on public.%I for insert to investogenie_web
       with check (current_setting(''investogenie.worker'', true) = ''on'')', relation);
  end loop;
end
$$;
drop policy if exists trade_review_worker_fill_update on public.trade_review_fills;
create policy trade_review_worker_fill_update on public.trade_review_fills for update to investogenie_web
  using (current_setting('investogenie.worker', true) = 'on')
  with check (current_setting('investogenie.worker', true) = 'on');

drop policy if exists trade_review_confirm_link on public.trade_review_links;
create policy trade_review_confirm_link on public.trade_review_links for insert to investogenie_web
  with check (user_id = nullif(current_setting('investogenie.user_id', true), '')::uuid);
drop policy if exists trade_review_edit_link on public.trade_review_links;
create policy trade_review_edit_link on public.trade_review_links for update to investogenie_web
  using (user_id = nullif(current_setting('investogenie.user_id', true), '')::uuid)
  with check (user_id = nullif(current_setting('investogenie.user_id', true), '')::uuid);

create index if not exists trade_review_browser_alert_idx
  on public.browser_notification_events(trade_review_alert_id) where trade_review_alert_id is not null;
create index if not exists trade_review_mobile_alert_idx
  on public.mobile_notification_log(trade_review_alert_id) where trade_review_alert_id is not null;

create or replace function public.trade_review_broker_date(value text)
returns date language plpgsql stable as $$
begin
  if value ~ '^\d{4}-\d{2}-\d{2}($|[T ])' then
    return left(value,10)::date;
  elsif value ~ '^[0-9]{2}-[A-Za-z]{3}-[0-9]{4}$' then
    return to_date(value,'DD-Mon-YYYY');
  end if;
  return null;
exception when datetime_field_overflow or invalid_datetime_format then
  return null;
end
$$;

create or replace function public.trade_review_execution_time(value text)
returns timestamptz language plpgsql stable as $$
begin
  if value ~ '^[0-9]{2}-[A-Za-z]{3}-[0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}$' then
    return (public.trade_review_broker_date(left(value,11)) + right(value,8)::time) at time zone 'Asia/Kolkata';
  end if;
  if value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' then
    return value::timestamptz;
  end if;
  return null;
exception when datetime_field_overflow or invalid_datetime_format then
  return null;
end
$$;

-- Exact repeated trade-book rows share a fingerprint. Include the order ID or
-- trade ID when supplied, so distinct, identically priced executions stay distinct.
create or replace function public.archive_trade_review_fill(s public.breeze_broker_snapshots)
returns void language sql security definer set search_path = public, pg_temp as $$
  with archived as (
  insert into public.trade_review_fills
    (user_id,asset_id,broker_key,exchange,stock_code,order_id,trade_id,side,trade_date,
     quantity,reported_amount,amount_field,brokerage,taxes,broker_time,executed_at,first_seen_at)
  select s.user_id,
         coalesce(m.asset_id,a.id),
         md5(jsonb_build_array(s.exchange_code,upper(s.stock_code),
           coalesce(s.raw_data->>'trade_id',s.raw_data->>'exchange_trade_id',s.order_id,
                    regexp_replace(s.external_key,'\|[0-9]+$','')),
           upper(s.action),s.raw_data->>'trade_date',
           s.raw_data->>'exchange_trade_time',s.quantity,s.average_price)::text),
         s.exchange_code,upper(s.stock_code),s.order_id,
         coalesce(s.raw_data->>'trade_id',s.raw_data->>'exchange_trade_id'),
         case when upper(s.action) in ('BUY','B') then 'BUY' else 'SELL' end,
         public.trade_review_broker_date(s.raw_data->>'trade_date'),
         s.quantity,s.average_price,
         case when nullif(s.raw_data->>'average_price','') is not null then 'average_price'
              when nullif(s.raw_data->>'average_cost','') is not null then 'average_cost'
              when nullif(s.raw_data->>'price','') is not null then 'price' end,
         s.raw_data->>'brokerage_amount',s.raw_data->>'total_taxes',
         coalesce(s.raw_data->>'exchange_trade_time',s.raw_data->>'trade_time'),
         public.trade_review_execution_time(coalesce(s.raw_data->>'exchange_trade_time',s.raw_data->>'trade_time')),
         s.captured_at
    from (select 1) input
    left join public.breeze_instrument_map m
      on m.exchange_code=s.exchange_code and m.stock_code=upper(s.stock_code)
    left join lateral (
      select id from public.assets
       where country='IN' and exchange=s.exchange_code and ticker=upper(s.stock_code)
       order by is_active desc, id limit 1
    ) a on m.asset_id is null
   where s.snapshot_type='TRADE' and s.exchange_code in ('NSE','BSE')
     and nullif(trim(s.stock_code),'') is not null
     and upper(s.action) in ('BUY','SELL','B','S') and s.quantity>0 and s.average_price>0
  on conflict (user_id,broker_key) do update
    set asset_id=coalesce(trade_review_fills.asset_id,excluded.asset_id),
        brokerage=coalesce(excluded.brokerage,trade_review_fills.brokerage),
        taxes=coalesce(excluded.taxes,trade_review_fills.taxes),
        broker_time=coalesce(trade_review_fills.broker_time,excluded.broker_time),
        executed_at=coalesce(trade_review_fills.executed_at,excluded.executed_at)
  returning id,user_id,asset_id,trade_date,side,executed_at
  )
  insert into public.trade_review_links (user_id,fill_id,alert_id,match_kind)
  select f.user_id,f.id,a.candidates[1],'TIME_MATCH'
    from archived f
    cross join lateral (
      select array_agg(r.id) candidates
        from public.trade_review_alerts r
       where r.user_id=f.user_id and r.asset_id=f.asset_id and r.market='IN'
         and r.session_date=f.trade_date and r.captured_at <= f.executed_at
         and r.captured_at >= f.executed_at - interval '30 minutes'
         and (exists (select 1 from public.browser_notification_events b where b.trade_review_alert_id=r.id)
              or exists (select 1 from public.mobile_notification_log n where n.trade_review_alert_id=r.id and n.sent_count>0))
    ) a
   where f.side='BUY' and cardinality(a.candidates)=1
  on conflict (user_id,fill_id) do nothing;
$$;

create or replace function public.capture_trade_review_fill()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.archive_trade_review_fill(new);
  return new;
end
$$;
drop trigger if exists capture_trade_review_fill on public.breeze_broker_snapshots;
create trigger capture_trade_review_fill
  after insert or update on public.breeze_broker_snapshots
  for each row when (new.snapshot_type='TRADE')
  execute function public.capture_trade_review_fill();

with historical as (
  insert into public.trade_review_alerts
    (user_id,market,asset_id,engine,status,captured_at,session_date,legacy_browser_id)
  select user_id,market,asset_id,split_part(signature,'|',1),kind,created_at,
         (created_at at time zone case when market='IN' then 'Asia/Kolkata' else 'America/New_York' end)::date,id
    from public.browser_notification_events
   where trade_review_alert_id is null and asset_id is not null
     and kind in ('CANDIDATE_READY','TACTICAL_RADAR')
  on conflict (legacy_browser_id) do nothing
  returning id,legacy_browser_id
)
update public.browser_notification_events b set trade_review_alert_id=h.id
  from historical h where b.id=h.legacy_browser_id;

select public.archive_trade_review_fill(s)
  from public.breeze_broker_snapshots s where s.snapshot_type='TRADE';
