import { syncEpicentrWaybill } from "./epicentr.ts";

const id = "aabbccdd-1111-2222-3333-123456789abc";
const ttn = "20451612345678";
const order = (number: string, statusCode = "confirmed_by_merchant") =>
  Response.json({
    data: { order: { id, statusCode, address: { shipment: { provider: "nova_poshta", number } } } },
  });
const equal = (actual: unknown, expected: unknown) => {
  if (actual !== expected) throw new Error(`Expected ${expected}, received ${actual}`);
};
Deno.test("send number to Epicentr and confirm it by reading the order", async () => {
  const calls: string[] = [];
  const request = (async (_url: URL | Request | string, init?: RequestInit) => {
    calls.push(init?.method ?? "GET");
    if (init?.method === "PATCH") {
      equal(init.body, JSON.stringify({ number: ttn }));
      return new Response(null, { status: 204 });
    }
    return order(calls.length === 1 ? "" : ttn);
  }) as typeof fetch;
  await syncEpicentrWaybill(id, ttn, "test", request);
  equal(calls.join(","), "GET,PATCH,GET");
});
Deno.test("already confirmed number is not transmitted again", async () => {
  let count = 0;
  const request = (async () => {
    count++;
    return order(ttn);
  }) as typeof fetch;
  await syncEpicentrWaybill(id, ttn, "test", request);
  equal(count, 1);
});
Deno.test("another existing waybill is never overwritten", async () => {
  let count = 0;
  const request = (async () => {
    count++;
    return order("20451611111111");
  }) as typeof fetch;
  let failed = false;
  try {
    await syncEpicentrWaybill(id, ttn, "test", request);
  } catch {
    failed = true;
  }
  equal(failed, true);
  equal(count, 1);
});
Deno.test("a lost PATCH response is recovered from confirmed order state", async () => {
  let count = 0;
  const request = (async (_url: URL | Request | string, init?: RequestInit) => {
    count++;
    if (init?.method === "PATCH") throw new Error("timeout");
    return order(count === 1 ? "" : ttn);
  }) as typeof fetch;
  await syncEpicentrWaybill(id, ttn, "test", request);
  equal(count, 3);
});
