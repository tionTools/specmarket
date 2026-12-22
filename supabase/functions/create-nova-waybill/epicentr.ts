type Row = Record<string, unknown>;
const record = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const text = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value).trim() : "";

function shipmentFromOrder(payload: unknown) {
  const root = record(payload);
  const data = record(root.data);
  const order = record(data.order);
  const topOrder = record(root.order);
  const item = Object.keys(order).length
    ? order
    : Object.keys(data).length
    ? data
    : Object.keys(topOrder).length
    ? topOrder
    : root;
  return {
    id: text(item.id),
    status: text(item.statusCode ?? item.status),
    shipment: record(record(item.address).shipment),
  };
}

export async function syncEpicentrWaybill(
  externalId: string,
  ttn: string,
  token: string,
  request: typeof fetch = fetch,
) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(externalId)) {
    throw new Error("Не найден внешний идентификатор заказа Эпицентра.");
  }
  if (!/^\d{14}$/.test(ttn)) throw new Error("Некорректный номер ТТН Новой почты.");
  if (!token) throw new Error("Ключ API Эпицентра не настроен.");
  const base = "https://merchant-api.epicentrm.com.ua";
  const id = encodeURIComponent(externalId);
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  async function readOrder() {
    const response = await request(`${base}/v6/oms/orders/${id}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Эпицентр не вернул заказ (HTTP ${response.status}).`);
    const order = shipmentFromOrder(await response.json());
    if (!order.id || order.id.toLowerCase() !== externalId.toLowerCase()) {
      throw new Error("Эпицентр вернул данные другого или неизвестного заказа.");
    }
    if (text(order.shipment.provider).toLowerCase() !== "nova_poshta") {
      throw new Error("В Эпицентре выбрана другая служба доставки.");
    }
    return order;
  }
  const current = await readOrder();
  const currentNumber = text(current.shipment.number).replace(/\s/g, "");
  if (currentNumber === ttn) return;
  if (currentNumber) throw new Error(`В Эпицентре уже указан другой номер ТТН: ${currentNumber}.`);
  if (/cancel|return|completed|finished|closed|скас|повер|заверш|закр/i.test(current.status)) {
    throw new Error("Эпицентр вернул завершённый, отменённый или возвращённый заказ.");
  }
  let changeError = "";
  try {
    const response = await request(`${base}/v1/oms/orders/${id}/shipment-number`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ number: ttn }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const message = (await response.text()).trim().slice(0, 400);
      changeError = `Эпицентр отклонил передачу ТТН (HTTP ${response.status}). ${message}`;
    }
  } catch (error) {
    changeError = error instanceof Error ? error.message : "Не удалось передать ТТН.";
  }
  const confirmed = await readOrder();
  if (text(confirmed.shipment.number).replace(/\s/g, "") !== ttn) {
    throw new Error(
      changeError || "Эпицентр ещё не подтвердил сохранение номера ТТН. Повторите передачу.",
    );
  }
}
