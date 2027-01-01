import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  hasConfirmedCarrierMovement,
  hasPhysicalShipmentMovement,
} from "../../../src/lib/physical-shipment.ts";
const money = (x: number) => Math.round(x * 100) / 100;
const methods: Record<string, string> = {
  pay_on_delivery: "Наложенный платёж",
  cod: "Наложенный платёж",
  cash_on_delivery: "Наложенный платёж",
  postpayment: "Наложенный платёж",
  monobank: "Оплата через Монобанк",
  card: "Оплата картой",
  invoice: "Оплата по счёту",
  prepayment: "Предоплата",
  bnpl: "Рассрочка",
  prom_payment: "Пром-оплата",
};
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization,apikey,content-type,x-client-info",
};
const reply = (result: unknown) => Response.json(result, { headers });
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers });
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const token = Deno.env.get("CRM_SHEET_EXPORT_TOKEN") || "";
  const url = Deno.env.get("CRM_SHEET_WEBAPP") || "";
  if (token.length < 40 || !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) {
    return reply({ ok: false, paused: true });
  }
  try {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
    });
    const { data: { user } } = await db.auth.getUser();
    if (!user?.email || user.email.toLowerCase() === "guest@gmail.com") {
      return reply({ ok: false, paused: true });
    }
    const { ids, deleted = {} } = await req.json();
    if (
      !Array.isArray(ids) || !ids.length || ids.length > 50 ||
      !ids.every((id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id))
    ) return reply({ ok: false, paused: true });
    const at = Date.now();
    const rows = [];
    const { data, error } = await db.from("crm_orders").select(
      "id,excel_copied,order_number,order_label,order_date,order_time,platform,status,delivery,shipping,acquiring,extra_expenses,crm_order_items(position,product_name,size,quantity,price,cost,royalty_amount,royalty_percent),crm_order_item_returns(item_position,returned_quantity)",
    ).in("id", ids);
    if (error || !data) throw Error();
    const missing = ids.filter((id: string) => !data.some((o) => o.id === id));
    const removals = [];
    if (missing.length) {
      const admin = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      );
      const check = await admin.from("crm_orders").select("id").in("id", missing);
      if (check.error || !check.data || check.data.length) throw Error();
      for (const id of missing) {
        if (typeof deleted[id] === "string" && /^(0[1-9]|1[0-2])$/.test(deleted[id])) {
          removals.push({ id, month: deleted[id] });
        }
      }
    }
    for (const o of data) {
      const iso = /^(2027)-(\d{2})-(\d{2})$/.exec(o.order_date);
      const orderDate = iso ? `${iso[3]}.${iso[2]}.${iso[1]}` : o.order_date;
      if (!/^\d{2}\.\d{2}\.2027$/.test(orderDate)) continue;
      const d = o.delivery ?? {},
        t = String(d.trackingNormalizedStatus ?? "").trim().toLowerCase(),
        ttn = String(d.ttn ?? "").trim();
      if (!ttn || t === "deleted") continue;
      if (
        (/скас|отмен|cancel|повер|возврат|return|refund|відмов.*отрим/i.test(o.status) ||
          ["returning", "returned"].includes(t)) &&
        !(o.platform === "Эпицентр"
          ? hasConfirmedCarrierMovement(d)
          : hasPhysicalShipmentMovement(d))
      ) continue;
      let sale = 0, cost = 0, royalty = 0, returned = 0, units = 0;
      const all: string[] = [], left: string[] = [];
      for (const i of o.crm_order_items.sort((a, b) => a.position - b.position)) {
        const qty = Number(i.quantity),
          n = Math.max(
            0,
            qty - Number(
              o.crm_order_item_returns.find((r) => r.item_position === i.position)
                ?.returned_quantity ?? 0,
            ),
          );
        if (!(qty > 0)) throw Error();
        const label = [i.product_name, i.size].filter(Boolean).join(" ");
        all.push(label + " × " + qty);
        if (n) left.push(label + " × " + n);
        units += n;
        returned += i.price * (qty - n);
        sale += i.price * n;
        cost += i.cost * n;
        royalty += i.royalty_amount != null
          ? i.royalty_amount * n / qty
          : i.price * n * (i.royalty_percent ?? (o.platform === "Каста" ? 22 : 0)) / 100;
      }
      if (!all.length) throw Error();
      const paid = Number(d.paymentAmount || 0),
        fee = Number(o.acquiring || 0),
        extra = Number(o.extra_expenses || 0),
        ship = Number(o.shipping || 0);
      const revenue = o.platform === "Каста" ? Math.max(0, paid - returned) : paid;
      const actual = money(revenue - cost - royalty - ship - fee - extra);
      const number = String(o.order_label || o.order_number);
      const note = [methods[d.paymentMethod] || d.paymentMethod, ttn, number].filter(Boolean)
        .join(" ");
      const values = [
        orderDate,
        o.platform === "Эпицентр" ? "Эпик" : o.platform,
        (units ? left : all).join(", "),
        ...(units
          ? [money(cost), money(sale), revenue || "", money(royalty), ship || "", fee || ""]
          : ["", "", actual || "", "", "", ""]),
      ];
      if (
        ![actual, extra, ...values.filter((x) => typeof x === "number")].every(Number.isFinite)
      ) throw Error();
      rows.push({
        id: o.id,
        number,
        ttn,
        note,
        values,
        full: !units,
        actual: paid || !units ? actual : null,
        extra,
        sort: orderDate.slice(0, 2) + " " + (o.order_time || "00:00") + " " + number,
      });
    }

    if (!rows.length && !removals.length) return reply({ ok: true });
    const payload = JSON.stringify({
      at,
      removals,
      rows: rows.sort((a, b) => a.sort.localeCompare(b.sort)),
    });
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(token),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = btoa(
      String.fromCharCode(
        ...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload))),
      ),
    );
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload, signature }),
      signal: AbortSignal.timeout(45000),
    });
    if (!resp.ok) throw Error();
    const ack = await resp.json();
    if (ack.ok !== true || ack.at !== at || ack.paused) {
      return reply({ ok: false, paused: !!ack.paused });
    }
    // Only rows included in the acknowledged write, never skipped IDs or removals.
    const copiedIds = rows.map((row) => row.id);
    const unmarked = data.filter((o) => !o.excel_copied && copiedIds.includes(o.id));
    if (unmarked.length) {
      const marked = await db.rpc("set_crm_orders_excel_copied", {
        p_order_ids: unmarked.map((o) => o.id),
        p_copied: true,
      });
      if (marked.error || marked.data !== unmarked.length) throw Error();
    }
    return reply({
      ok: true,
      copiedIds,
      warning: !!ack.warning,
      paused: !!ack.paused,
    });
  } catch {
    return reply({ ok: false });
  }
});
