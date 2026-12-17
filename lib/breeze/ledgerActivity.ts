import { tenantQuery } from "@/lib/db";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ACTIVITY_LIMIT = 50;

interface BrokerTradeRow {
  id: string;
  ticker: string;
  side: string;
  trade_date: string | null;
  quantity: string;
  price: string;
}

export interface BreezeLedgerExecution {
  id: string;
  ticker: string;
  side: "BUY" | "SELL";
  executedOn: string;
  quantity: number;
  price: number;
}

function executionDate(value: string | null): string | null {
  const date = value?.trim() ?? "";
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(date);
  const broker = /^(\d{2})-([a-z]{3})-(\d{4})(?:$| )/i.exec(date);
  const month = broker ? MONTHS.indexOf(broker[2].toLowerCase()) + 1 : 0;
  const normalized = iso ? iso[0].slice(0, 10)
    : broker && month ? `${broker[3]}-${String(month).padStart(2, "0")}-${broker[1]}` : "";
  const stamp = Date.parse(normalized);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === normalized ? normalized : null;
}

export function toBreezeLedgerExecution(row: BrokerTradeRow): BreezeLedgerExecution | null {
  const executedOn = executionDate(row.trade_date);
  const side = row.side.trim().toUpperCase();
  const quantity = Number(row.quantity);
  const price = Number(row.price);
  if (!executedOn || !Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity <= 0) return null;
  if (side !== "BUY" && side !== "B" && side !== "SELL" && side !== "S") return null;
  return { id: row.id, ticker: row.ticker, side: side === "BUY" || side === "B" ? "BUY" : "SELL", executedOn, quantity, price };
}

export async function getBreezeLedgerActivity(userId: string): Promise<BreezeLedgerExecution[]> {
  const rows = await tenantQuery<BrokerTradeRow>(userId,
    `select s.external_key id, coalesce(a.ticker,s.stock_code) ticker, s.action side,
            s.raw_data->>'trade_date' trade_date, s.quantity::text quantity, s.average_price::text price
       from public.breeze_broker_snapshots s
       left join public.breeze_instrument_map m
         on m.exchange_code=s.exchange_code and m.stock_code=upper(s.stock_code)
       left join public.assets a on a.id=m.asset_id
      where s.user_id=$1 and s.snapshot_type='TRADE' and s.exchange_code='NSE'
        and lower(s.action) in ('buy','b','sell','s') and s.stock_code is not null
        and s.quantity > 0 and s.average_price > 0`,
    [userId],
  );
  return rows.flatMap((row) => {
    const execution = toBreezeLedgerExecution(row);
    return execution ? [execution] : [];
  }).sort((a, b) => b.executedOn.localeCompare(a.executedOn) || b.id.localeCompare(a.id)).slice(0, ACTIVITY_LIMIT);
}
