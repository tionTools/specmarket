import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { syncEpicentrWaybill } from "./epicentr.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
type Row = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const reply = (body: Row) => Response.json(body, { headers: cors });
const ref = (value: unknown) => {
  const result = text(value);
  if (!/^[0-9a-f-]{36}$/i.test(result)) {
    throw new Error("Выберите значение из справочника Новой почты.");
  }
  return result;
};
const positive = (value: unknown) => {
  const result = Number(value);
  if (!Number.isFinite(result) || result <= 0) {
    throw new Error("Проверьте вес, габариты и объявленную стоимость.");
  }
  return result;
};
const phone = (value: unknown) => {
  const digits = text(value).replace(/\D/g, "").replace(/^0/, "380");
  if (!/^380\d{9}$/.test(digits)) throw new Error("Проверьте телефон отправителя и получателя.");
  return digits;
};
class NovaRejected extends Error {}

async function nova(
  modelName: string,
  calledMethod: string,
  methodProperties: Row,
): Promise<Row[]> {
  const apiKey = Deno.env.get("NOVA_POSHTA_API_KEY");
  if (!apiKey) throw new Error("Ключ Новой почты не настроен.");
  const result = await fetch("https://api.novaposhta.ua/v2.0/json/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey, modelName, calledMethod, methodProperties }),
    signal: AbortSignal.timeout(20000),
  });
  if (!result.ok) throw new Error("Новая почта вернула HTTP " + result.status);
  const body = await result.json();
  if (body.success === false) {
    throw new NovaRejected((body.errors ?? []).join("; ") || "Новая почта отклонила запрос.");
  }
  if (body.success !== true || !Array.isArray(body.data)) {
    throw new Error("Неожиданный ответ Новой почты.");
  }
  return body.data;
}

async function senderPaymentControl(sender: string): Promise<boolean | null> {
  try {
    const [options] = await nova("Counterparty", "getCounterpartyOptions", { Ref: sender });
    const value = options?.CanAfterpaymentOnGoodsCost;
    if (value === true || value === "true" || value === "1" || value === 1) return true;
    if (value === false || value === "false" || value === "0" || value === 0) return false;
  } catch {
    // The creation request still uses payment control; Nova Poshta validates the service.
  }
  return null;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    if (request.method !== "POST") throw new Error("Недопустимый запрос.");
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !anonKey || !serviceKey) throw new Error("Supabase не настроен.");
    const auth = createClient(url, anonKey, {
      global: { headers: { Authorization: request.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await auth.auth.getUser();
    if (!user || user.email?.toLowerCase() === "guest@gmail.com") throw new Error("Нет доступа.");
    const body = await request.json() as Row;
    const admin = createClient(url, serviceKey);
    const orderId = ref(body.orderId);
    const { data: order, error: readError } = await admin.from("crm_orders")
      .select("id, platform, external_id, status, delivery").eq("id", orderId)
      .single();
    if (readError || !order) throw new Error("Заказ не найден.");
    if (order.platform !== "Эпицентр" && order.external_id) {
      throw new Error("Создание ТТН доступно только для Эпицентра и ручных заказов.");
    }
    const delivery = order.delivery as Row;
    if (!/nova|новая почта|нова пошта/i.test(text(delivery.carrier))) {
      throw new Error("В заказе выбрана другая служба доставки.");
    }
    if (
      /скас|отмен|cancel|повер|возврат|return|refund|заверш|закр|completed|finished|closed/i.test(
        order.status,
      )
    ) {
      throw new Error("Заказ завершён, отменён или возвращён.");
    }
    const action = text(body.action);
    const epicentrExternalId = order.platform === "Эпицентр" ? text(order.external_id) : "";
    async function publishToEpicentr(ttn: string): Promise<Row> {
      if (!epicentrExternalId) return { ok: true, ttn };
      let epicentrMessage = "";
      try {
        await syncEpicentrWaybill(
          epicentrExternalId,
          ttn,
          Deno.env.get("EPICENTR_API_TOKEN") ?? "",
        );
      } catch (error) {
        epicentrMessage = error instanceof Error ? error.message : "Эпицентр не подтвердил ТТН.";
      }
      // Persist the marketplace result without replacing concurrent payment or delivery edits.
      try {
        const { data: current, error } = await admin.from("crm_orders")
          .select("delivery,updated_at").eq("id", orderId).single();
        if (!error && current && text(current.delivery?.ttn).replace(/\s/g, "") === ttn) {
          const observed = epicentrMessage ? (current.delivery.epicentrTtn ?? "") : ttn;
          await admin.from("crm_orders").update({
            delivery: { ...current.delivery, epicentrTtn: observed },
          }).eq("id", orderId).eq("updated_at", current.updated_at);
        }
      } catch {
        // A subsequent marketplace sync will refresh the observed number.
      }
      return {
        ok: true,
        ttn,
        epicentrSynced: !epicentrMessage,
        ...(epicentrMessage ? { epicentrMessage } : {}),
      };
    }
    if (action === "sync_epicentr") {
      if (order.platform !== "Эпицентр" || !order.external_id) {
        throw new Error("Заказ не относится к Эпицентру.");
      }
      const ttn = text(delivery.ttn).replace(/\s/g, "");
      if (!/^\d{14}$/.test(ttn)) throw new Error("В заказе отсутствует номер ТТН Новой почты.");
      return reply(await publishToEpicentr(ttn));
    }
    if (text(delivery.ttn)) throw new Error("У заказа уже есть ТТН.");
    if (action === "senders") {
      const senders = await nova("Counterparty", "getCounterparties", {
        CounterpartyProperty: "Sender",
        Page: "1",
      });
      const rows = await Promise.all(senders.map(async (sender) => ({
        ...sender,
        canPaymentControl: await senderPaymentControl(ref(sender.Ref)),
      })));
      return reply({ ok: true, rows });
    }
    if (action === "contacts") {
      return reply({
        ok: true,
        rows: await nova("Counterparty", "getCounterpartyContactPersons", {
          Ref: ref(body.sender),
          Page: "1",
        }),
      });
    }
    if (action === "cities") {
      const search = text(body.search);
      if (search.length < 2) throw new Error("Введите название города.");
      return reply({
        ok: true,
        rows: await nova("Address", "getCities", { FindByString: search, Limit: "100", Page: "1" }),
      });
    }
    if (action === "warehouses") {
      const search = text(body.search);
      return reply({
        ok: true,
        rows: await nova("Address", "getWarehouses", {
          CityRef: ref(body.city),
          ...(/^\d+$/.test(search) ? { WarehouseId: search } : { FindByString: search }),
          Limit: "100",
          Page: "1",
        }),
      });
    }
    if (action !== "create") throw new Error("Недопустимое действие.");

    const firstName = text(body.recipientFirstName);
    const lastName = text(body.recipientLastName);
    const middleName = text(body.recipientMiddleName);
    if (!firstName || !lastName) throw new Error("Укажите имя и фамилию получателя.");
    const cost = positive(body.cost);
    const weight = positive(body.weight);
    const length = positive(body.length);
    const width = positive(body.width);
    const height = positive(body.height);
    const cod = Number(body.cod);
    if (!Number.isFinite(cod) || cod < 0 || cod > cost) {
      throw new Error("Проверьте сумму наложенного платежа.");
    }
    const payer = body.payer === "Sender"
      ? "Sender"
      : body.payer === "Recipient"
      ? "Recipient"
      : "";
    if (!payer) throw new Error("Выберите плательщика доставки.");
    const paymentMethod = body.paymentMethod === "NonCash" ? "NonCash" : "Cash";
    const description = text(body.description);
    if (!description) throw new Error("Укажите описание груза.");
    const params: Row = {
      Sender: ref(body.sender),
      ContactSender: ref(body.contact),
      SendersPhone: phone(body.senderPhone),
      CitySender: ref(body.senderCity),
      SenderAddress: ref(body.senderWarehouse),
      CityRecipient: ref(body.recipientCity),
      RecipientAddress: ref(body.recipientWarehouse),
      RecipientsPhone: phone(body.recipientPhone),
      ServiceType: "WarehouseWarehouse",
      CargoType: "Parcel",
      SeatsAmount: "1",
      Cost: String(cost),
      Weight: String(weight),
      VolumeGeneral: String(length * width * height / 1000000),
      OptionsSeat: [{
        weight,
        volumetricLength: length,
        volumetricWidth: width,
        volumetricHeight: height,
        volumetricVolume: length * width * height / 1000000,
      }],
      Description: description,
      PayerType: payer,
      PaymentMethod: paymentMethod,
      DateTime: new Intl.DateTimeFormat("uk-UA", {
        timeZone: "Europe/Kyiv",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }).format(new Date()),
      ...(cod > 0 ? { AfterpaymentOnGoodsCost: String(cod) } : {}),
    };

    const { data: previous, error: previousError } = await admin.from("crm_nova_waybills").select(
      "ttn",
    ).eq("order_id", orderId).maybeSingle();
    if (previousError) throw new Error(previousError.message);
    if (previous) {
      if (!previous.ttn) {
        throw new Error(
          "Создание уже начато. Проверьте кабинет Новой почты перед повторной попыткой.",
        );
      }
      const { error } = await admin.rpc("attach_crm_nova_waybill", { p_order_id: orderId });
      if (error) throw new Error("ТТН уже создана: " + previous.ttn + ". " + error.message);
      return reply(await publishToEpicentr(previous.ttn));
    }
    if (cod > 0 && await senderPaymentControl(ref(body.sender)) === false) {
      throw new Error(
        "У выбранного отправителя не подключён контроль оплаты. Выберите отправителя с действующим договором NovaPay.",
      );
    }

    const { error: claimError } = await admin.from("crm_nova_waybills").insert({
      order_id: orderId,
    });
    if (claimError) {
      throw new Error(
        "Не удалось зарезервировать создание ТТН. Проверьте, не оформляется ли заказ уже.",
      );
    }
    // Recheck after acquiring the durable reservation.
    const { data: fresh, error: freshError } = await admin.from("crm_orders").select("delivery").eq(
      "id",
      orderId,
    ).single();
    if (freshError || text(fresh?.delivery?.ttn)) {
      await admin.from("crm_nova_waybills").delete().eq("order_id", orderId);
      throw new Error("Заказ изменился. Обновите его перед оформлением.");
    }
    try {
      const [recipient] = await nova("Counterparty", "save", {
        CounterpartyProperty: "Recipient",
        CounterpartyType: "PrivatePerson",
        FirstName: firstName,
        LastName: lastName,
        MiddleName: middleName,
        Phone: params.RecipientsPhone,
        CityRef: params.CityRecipient,
      });
      const contactData = recipient?.ContactPerson as { data?: Row[] } | undefined;
      params.Recipient = ref(recipient?.Ref);
      params.ContactRecipient = ref(contactData?.data?.[0]?.Ref);
    } catch (error) {
      // No waybill request has been sent.
      await admin.from("crm_nova_waybills").delete().eq("order_id", orderId);
      throw error;
    }
    let ttn = "";
    try {
      const [created] = await nova("InternetDocument", "save", params);
      ttn = text(created?.IntDocNumber);
      if (!/^\d{14}$/.test(ttn)) throw new Error("Новая почта не вернула номер ТТН.");
    } catch (error) {
      if (error instanceof NovaRejected) {
        await admin.from("crm_nova_waybills").delete().eq("order_id", orderId);
        throw error;
      }
      throw new Error(
        "Результат создания неизвестен. Проверьте кабинет Новой почты, не создавайте повторную ТТН. " +
          (error instanceof Error ? error.message : ""),
      );
    }
    const { error: saveError } = await admin.from("crm_nova_waybills").update({ ttn }).eq(
      "order_id",
      orderId,
    );
    if (saveError) throw new Error("ТТН создана: " + ttn + ". Не удалось записать её в CRM.");
    const { error: attachError } = await admin.rpc("attach_crm_nova_waybill", {
      p_order_id: orderId,
    });
    if (attachError) throw new Error("ТТН создана: " + ttn + ". " + attachError.message);
    return reply(await publishToEpicentr(ttn));
  } catch (error) {
    return reply({
      ok: false,
      message: error instanceof Error ? error.message : "Не удалось оформить ТТН.",
    });
  }
});
