import type { BreezeLedgerExecution } from "@/lib/breeze/ledgerActivity";

const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 6 });
const shares = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 });

export default function BreezeLedgerActivity({ rows }: { rows: BreezeLedgerExecution[] }) {
  return (
    <section className="mb-4 min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4">
      <h2 className="text-base font-semibold">Broker buys and sells</h2>
      <p className="mt-1 text-xs text-white/55">
        Recent NSE trades appear automatically after Breeze syncs. Strategy positions and their exits are tracked below.
      </p>
      {rows.length === 0 ? (
        <p className="mt-3 text-sm text-white/55">No executed trades received from Breeze yet.</p>
      ) : (
        <ul className="mt-3 divide-y divide-white/10">
          {rows.map((row) => (
            <li key={row.id} className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 py-2 text-sm sm:grid-cols-4">
              <span className="break-words font-semibold">{row.ticker}</span>
              <span className={row.side === "BUY" ? "text-emerald-300" : "text-rose-300"}>{row.side === "BUY" ? "Buy" : "Sell"}</span>
              <span className="tabular-nums">{shares.format(row.quantity)} × {rupees.format(row.price)}</span>
              <time dateTime={row.executedOn} className="text-white/55 sm:text-right">{row.executedOn}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
