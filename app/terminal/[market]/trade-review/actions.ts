"use server";

import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { tenantQuery } from "@/lib/db";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function linkTradeReviewFill(form: FormData) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const fillId = String(form.get("fillId") ?? "");
  const alertId = String(form.get("alertId") || form.get("alertReference") || "").trim();
  if (!UUID.test(fillId) || !UUID.test(alertId)) throw new Error("Select a broker record and alert.");
  const linked = await tenantQuery<{ fill_id: string }>(user.id,
    `insert into public.trade_review_links (user_id,fill_id,alert_id)
     select f.user_id,f.id,a.id
       from public.trade_review_fills f join public.trade_review_alerts a
         on a.user_id=f.user_id and a.asset_id=f.asset_id and a.market='IN'
      where f.user_id=$1 and f.id=$2 and a.id=$3 and a.session_date<=f.trade_date
     on conflict (user_id,fill_id) do update set
       alert_id=excluded.alert_id, match_kind='CONFIRMED', linked_at=now()
     where trade_review_links.match_kind <> 'CONFIRMED' returning fill_id::text`,
    [user.id, fillId, alertId]);
  if (!linked.length) throw new Error("The broker record is already linked or the alert does not match.");
  revalidatePath("/terminal/in/trade-review");
}

export async function unlinkTradeReviewFill(form: FormData) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const fillId = String(form.get("fillId") ?? "");
  if (!UUID.test(fillId)) throw new Error("Select a broker record.");
  await tenantQuery(user.id, "update public.trade_review_links set match_kind='DISMISSED' where user_id=$1 and fill_id=$2", [user.id, fillId]);
  revalidatePath("/terminal/in/trade-review");
}
