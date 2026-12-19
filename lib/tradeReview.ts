import "server-only";
import { tenantQuery } from "@/lib/db";
import type { MarketId } from "@/lib/types";

export interface ReviewEvidence {
  policy?: string;
  mode?: string;
  quoteAt?: string | null;
  quoteSource?: string | null;
  quotePurpose?: string;
  bid?: number | null;
  ask?: number | null;
  last?: number | null;
  trigger?: number | null;
  maximumEntry?: number | null;
  stop?: number | null;
  resistance?: number | null;
  estimatedRoundTripBps?: number;
  decision?: string;
}

interface TradeReviewFill {
  id: string;
  ticker: string;
  exchange: string;
  side: "BUY" | "SELL";
  trade_date: string | null;
  quantity: string;
  reported_amount: string;
  amount_field: string | null;
  brokerage: string | null;
  taxes: string | null;
  broker_time: string | null;
  order_id: string | null;
  trade_id: string | null;
  linked_alert_id: string | null;
  linked_at: string | null;
  linked_engine: string | null;
  link_kind: "CONFIRMED" | "TIME_MATCH" | null;
  linked_evidence: ReviewEvidence | null;
  next_sessions: Array<{ date: string; close: string }>;
  suggested_alerts: Array<{ id: string; engine: string; captured_at: string }>;
}

interface TradeReviewAlert {
  id: string;
  ticker: string;
  engine: string;
  status: string;
  captured_at: string;
  evidence: ReviewEvidence;
  linked_count: number;
  browser_queued: boolean;
  push_accepted: number;
}

export const TRADE_REVIEW_PAGE_SIZE = 30;

export async function getTradeReview(
  userId: string,
  market: MarketId,
  filters: { ticker: string; from: string; to: string; page: number },
) {
  const args = [userId, market, filters.ticker, filters.from || null, filters.to || null,
    TRADE_REVIEW_PAGE_SIZE + 1, (filters.page - 1) * TRADE_REVIEW_PAGE_SIZE];
  const [fills, alerts] = await Promise.all([
    market === "IN" ? tenantQuery<TradeReviewFill>(userId,
      `select f.id::text,coalesce(a.ticker,f.stock_code) ticker,f.exchange,f.side,f.trade_date::text,
              f.quantity::text,f.reported_amount::text,f.amount_field,f.brokerage,f.taxes,
              f.broker_time,f.order_id,f.trade_id,l.alert_id::text linked_alert_id,
              linked.captured_at::text linked_at,linked.engine linked_engine,l.match_kind link_kind,
              linked.evidence - 'bars' linked_evidence,coalesce(s.values,'[]'::jsonb) suggested_alerts,
              coalesce(path.sessions,'[]'::jsonb) next_sessions
         from public.trade_review_fills f
         left join public.assets a on a.id=f.asset_id
         left join public.trade_review_links l on l.user_id=f.user_id and l.fill_id=f.id and l.match_kind <> 'DISMISSED'
         left join public.trade_review_alerts linked on linked.user_id=l.user_id and linked.id=l.alert_id
         left join lateral (
           select jsonb_agg(to_jsonb(c) order by c.captured_at desc) values
             from (
               select r.id::text,r.engine,r.captured_at
                 from public.trade_review_alerts r
                where r.user_id=f.user_id and r.market=$2 and r.asset_id=f.asset_id
                  and r.session_date <= f.trade_date
                  and (f.side='SELL' or r.session_date=f.trade_date)
                order by r.captured_at desc limit 10
             ) c
         ) s on l.alert_id is null
         left join lateral (
           select jsonb_agg(to_jsonb(b) order by b.date) sessions
             from (
               select date::text,close::text from public.daily_ohlcv
                where asset_id=f.asset_id and date>f.trade_date and close>0
                  and source in ('NSE_BHAVCOPY','BSE_BHAVCOPY')
                order by date limit 3
             ) b
         ) path on true
        where f.user_id=$1 and ($3='' or coalesce(a.ticker,f.stock_code)=$3)
          and ($4::date is null or f.trade_date >= $4::date)
          and ($5::date is null or f.trade_date <= $5::date)
        order by f.trade_date desc nulls last,f.id desc limit $6 offset $7`, args) : Promise.resolve([]),
    tenantQuery<TradeReviewAlert>(userId,
      `select r.id::text,a.ticker,r.engine,r.status,r.captured_at::text,r.evidence - 'bars' evidence,
              exists(select 1 from public.browser_notification_events b
                where b.user_id=r.user_id and b.trade_review_alert_id=r.id) browser_queued,
              coalesce((select sum(n.sent_count)::int from public.mobile_notification_log n
                where n.user_id=r.user_id and n.trade_review_alert_id=r.id),0) push_accepted,
              (select count(*)::int from public.trade_review_links l
                where l.user_id=r.user_id and l.alert_id=r.id and l.match_kind <> 'DISMISSED') linked_count
         from public.trade_review_alerts r join public.assets a on a.id=r.asset_id
        where r.user_id=$1 and r.market=$2 and ($3='' or a.ticker=$3)
          and ($4::date is null or r.session_date >= $4::date)
          and ($5::date is null or r.session_date <= $5::date)
        order by r.captured_at desc,r.id desc limit $6 offset $7`, args),
  ]);
  return {
    fills: fills.slice(0, TRADE_REVIEW_PAGE_SIZE),
    alerts: alerts.slice(0, TRADE_REVIEW_PAGE_SIZE),
    hasMore: fills.length > TRADE_REVIEW_PAGE_SIZE || alerts.length > TRADE_REVIEW_PAGE_SIZE,
  };
}
