import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import AppShell from "@/components/app/AppShell";
import { getSessionUser } from "@/lib/auth";
import { normalizeMarket } from "@/lib/markets";
import { getTradeReview, type ReviewEvidence } from "@/lib/tradeReview";
import { linkTradeReviewFill, unlinkTradeReviewFill } from "./actions";

export const dynamic = "force-dynamic";

const field = "min-w-0 rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-sm text-white";
const button = "rounded-lg border border-white/15 px-3 py-2 text-sm text-white";
const missing = "Missing";
const formatter = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 4 });

function amount(value: string | number | null | undefined) {
  const n = value == null || value === "" ? NaN : Number(value);
  return Number.isFinite(n) ? formatter.format(n) : missing;
}

function dateFilter(value: string | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && value === parsed.toISOString().slice(0, 10) ? value : "";
}

function clock(value: string | null | undefined, market: "IN" | "US") {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("en-IN", {
      dateStyle: "medium", timeStyle: "medium", timeZone: market === "IN" ? "Asia/Kolkata" : "America/New_York",
    }).format(date)
    : missing;
}

function Evidence({ data, market }: { data: ReviewEvidence; market: "IN" | "US" }) {
  const levels = [
    ["Maximum entry", amount(data.maximumEntry)], ["Ask", amount(data.ask)],
    ["Bid", amount(data.bid)], ["Last", amount(data.last)],
    ["Trigger", amount(data.trigger)], ["Stop", amount(data.stop)],
    ["Resistance", amount(data.resistance)], ["Entry check", data.decision ?? missing],
    ["Rule version", data.policy ?? missing],
    ["Quote source", data.quoteSource ?? missing], ["Quote time", clock(data.quoteAt, market)],
    ...(data.quotePurpose ? [["Capture", data.quotePurpose]] : []),
    ["Estimated round-trip costs", data.estimatedRoundTripBps == null ? missing : `${data.estimatedRoundTripBps} bps`],
  ];
  return <dl className="mt-3 grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
    {levels.map(([label, value]) => <div key={label} className="min-w-0 rounded-lg bg-white/[0.04] p-2">
      <dt className="text-xs text-white/55">{label}</dt>
      <dd className={value === missing ? "text-amber-200" : "break-words tabular-nums"}>{value}</dd>
    </div>)}
  </dl>;
}

export default async function TradeReviewPage({ params, searchParams }: {
  params: Promise<{ market: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const market = normalizeMarket((await params).market);
  if (!market) notFound();
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const search = await searchParams;
  const param = (key: string) => typeof search[key] === "string" ? search[key] : undefined;
  const ticker = (param("ticker") ?? "").trim().toUpperCase().slice(0, 32);
  const from = dateFilter(param("from"));
  const to = dateFilter(param("to"));
  const page = Math.min(10_000, Math.max(1, Math.trunc(Number(param("page"))) || 1));
  const review = await getTradeReview(user.id, market, { ticker, from, to, page });
  const href = (next: number) => `?${new URLSearchParams({ ticker, from, to, page: String(next) })}`;

  return (
    <AppShell email={user.email} market={market} active="trade-ledger" title="Trade Review"
      subtitle="Review the original alert, its quote and price cap, and the broker record you matched to it.">
      <div className="min-w-0 space-y-6">
        <form className="grid items-end gap-3 rounded-2xl border border-white/10 p-4 sm:grid-cols-4">
          <label className="grid gap-1 text-sm">Ticker<input name="ticker" defaultValue={ticker} className={field} /></label>
          <label className="grid gap-1 text-sm">From<input name="from" type="date" defaultValue={from} className={field} /></label>
          <label className="grid gap-1 text-sm">To<input name="to" type="date" defaultValue={to} className={field} /></label>
          <button className={button}>Filter</button>
        </form>
        <section className="space-y-3">
          <h2 className="text-xl font-semibold">Broker records</h2>
          <p className="text-sm text-white/60">Breeze trade-book rows can aggregate executions. Review suggested alerts before confirming a link. Fees are the amounts reported by Breeze.</p>
          {!review.fills.length && <p className="text-sm text-white/60">No archived broker records match this view.</p>}
          {review.fills.map((fill) => {
            const perShare = fill.amount_field === "average_cost" ? Number(fill.reported_amount) / Number(fill.quantity)
              : fill.amount_field ? Number(fill.reported_amount) : null;
            const cap = fill.linked_evidence?.maximumEntry;
            return <article key={fill.id} className="min-w-0 rounded-2xl border border-white/10 p-4">
              <h3 className="font-semibold">{fill.ticker} · {fill.side} · {fill.exchange}</h3>
              <p className="mt-1 text-sm text-white/65">{fill.trade_date ?? "Trade date missing"} · {amount(fill.quantity)} shares · ₹{amount(perShare)} per share</p>
              <dl className="mt-3 grid grid-cols-2 gap-2 break-words text-sm sm:grid-cols-3">
                <div><dt className="text-white/55">Order ID</dt><dd>{fill.order_id ?? missing}</dd></div>
                <div><dt className="text-white/55">Execution ID</dt><dd>{fill.trade_id ?? missing}</dd></div>
                <div><dt className="text-white/55">Broker execution time</dt><dd>{fill.broker_time ?? missing}</dd></div>
                <div><dt className="text-white/55">Brokerage (₹)</dt><dd>{amount(fill.brokerage)}</dd></div>
                <div><dt className="text-white/55">Reported taxes (₹)</dt><dd>{amount(fill.taxes)}</dd></div>
                {fill.side === "BUY" && cap != null && perShare != null && <div>
                  <dt className="text-white/55">Fill minus maximum entry (₹)</dt><dd>{amount(perShare - cap)}</dd>
                </div>}
              </dl>
              <div className="mt-3 text-sm text-white/65">
                <p>Next official closes</p>
                {fill.next_sessions.length ? (
                  <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                    {fill.next_sessions.map((bar) => <li key={bar.date}>{bar.date} · ₹{amount(bar.close)}</li>)}
                  </ul>
                ) : <p className="text-amber-200">No subsequent official closes in the archive.</p>}
              </div>
              {fill.linked_alert_id && fill.linked_evidence ? <>
                <p className="mt-3 text-sm font-medium">{fill.link_kind === "TIME_MATCH" ? "Matched by time · unconfirmed" : "Confirmed link"} · {fill.linked_engine} · {clock(fill.linked_at, market)}</p>
                <Evidence data={fill.linked_evidence} market={market} />
                {fill.link_kind === "TIME_MATCH" && <form action={linkTradeReviewFill} className="mt-3">
                  <input type="hidden" name="fillId" value={fill.id} />
                  <input type="hidden" name="alertId" value={fill.linked_alert_id} />
                  <button className={button}>Confirm time match</button>
                </form>}
                <form action={unlinkTradeReviewFill} className="mt-3">
                  <input type="hidden" name="fillId" value={fill.id} /><button className={button}>Remove link</button>
                </form>
              </> : (
                <form action={linkTradeReviewFill} className="mt-3 flex flex-wrap gap-2">
                  <input type="hidden" name="fillId" value={fill.id} />
                  {fill.suggested_alerts.length > 0 && <select aria-label="Possible alert" name="alertId" className={field} defaultValue="">
                    <option value="">Select a possible alert</option>
                    {fill.suggested_alerts.map((alert) => <option key={alert.id} value={alert.id}>{alert.engine} · {clock(alert.captured_at, market)}</option>)}
                  </select>}
                  <input name="alertReference" aria-label="Alert reference" placeholder="Or paste alert reference" className={field} />
                  <button className={button}>Confirm link</button>
                  {!fill.suggested_alerts.length && <p className="w-full text-sm text-amber-200">No automatically suggested alert.</p>}
                </form>
              )}
            </article>;
          })}
        </section>
        <section className="space-y-3">
          <h2 className="text-xl font-semibold">Archived entry alerts</h2>
          {!review.alerts.length && <p className="text-sm text-white/60">No archived alerts match this view.</p>}
          {review.alerts.map((alert) => (
            <article key={alert.id} className="min-w-0 rounded-2xl border border-white/10 p-4">
              <h3 className="font-semibold">{alert.ticker} · {alert.engine}</h3>
              <p className="mt-1 text-sm text-white/65">{clock(alert.captured_at, market)} · {alert.status} · {alert.linked_count} linked broker records</p>
              <p className="mt-1 text-xs text-white/55">
                Browser queue {alert.browser_queued ? "recorded" : "missing"} · Push acceptances {alert.push_accepted || "none recorded"}
              </p>
              <Evidence data={alert.evidence} market={market} />
              <p className="mt-2 break-all text-xs text-white/55">Alert reference {alert.id}</p>
            </article>
          ))}
        </section>
        <nav aria-label="Trade Review pages" className="flex flex-wrap items-center gap-3">
          {page > 1 && <Link className={button} href={href(page - 1)}>Previous</Link>}
          <span className="text-sm text-white/60">Page {page}</span>
          {review.hasMore && <Link className={button} href={href(page + 1)}>Next</Link>}
        </nav>
      </div>
    </AppShell>
  );
}
