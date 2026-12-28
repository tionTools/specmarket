import { novaStatus } from './nova-poshta.ts'
import { automaticPickupDeadline } from '../pickup-reminders.ts'

type NovaPayload = { status?: number; body?: unknown; error?: Error }

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

function payload(data: unknown): NovaPayload {
  return { body: { success: true, data: Array.isArray(data) ? data : [data] } }
}

async function withNovaResponses(
  responses: NovaPayload[],
  run: (calls: string[], requests: Array<{ modelName: string; calledMethod: string; methodProperties: Record<string, unknown> }>) => Promise<void>,
) {
  const originalFetch = globalThis.fetch
  const previousKey = Deno.env.get('NOVA_POSHTA_API_KEY')
  const calls: string[] = []
  const requests: Array<{ modelName: string; calledMethod: string; methodProperties: Record<string, unknown> }> = []
  Deno.env.set('NOVA_POSHTA_API_KEY', 'test-key')
  globalThis.fetch = async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as { modelName: string; calledMethod: string }
    calls.push(`${request.modelName}.${request.calledMethod}`)
    requests.push(request as { modelName: string; calledMethod: string; methodProperties: Record<string, unknown> })
    const next = responses.shift()
    if (!next) throw new Error('Unexpected Nova request')
    if (next.error) throw next.error
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 })
  }
  try {
    await run(calls, requests)
  } finally {
    globalThis.fetch = originalFetch
    if (previousKey) Deno.env.set('NOVA_POSHTA_API_KEY', previousKey)
    else Deno.env.delete('NOVA_POSHTA_API_KEY')
  }
}

const shipmentA = { Status: 'В дорозі', StatusCode: '101', CityRecipient: 'Київ', WarehouseRecipient: 'Відділення 1' }
const shipmentB = { Status: 'В дорозі', StatusCode: '101', CityRecipient: 'Львів', WarehouseRecipient: 'Відділення 2' }

Deno.test('ordinary Nova tracking keeps its base status and uses a DocumentNumber redirect lookup', async () => {
  await withNovaResponses([payload(shipmentA), payload([])], async (calls, requests) => {
    const result = await novaStatus('A')
    assert(result.status === shipmentA.Status, 'base Nova status changed')
    assert(result.activeTtn === 'A', 'ordinary shipment changed its TTN')
    assert(calls.join(',') === 'TrackingDocument.getStatusDocuments,AdditionalService.getRedirectionOrdersList', 'unexpected Nova flow')
    assert(requests[1]?.methodProperties.DocumentNumber === 'A', 'redirect lookup did not use DocumentNumber')
  })
})

Deno.test('a failed redirection lookup does not fail base Nova tracking', async () => {
  await withNovaResponses([payload(shipmentA), { body: { success: false, errors: ['unavailable'] } }], async () => {
    const result = await novaStatus('A')
    assert(result.activeTtn === 'A', 'failed redirect lookup changed active TTN')
    assert(result.status === shipmentA.Status, 'failed redirect lookup changed base status')
    assert(Boolean(result.details?.trackingRedirectLookupError), 'redirect error was not recorded')
  })
})

Deno.test('a failed redirect lookup opens the run circuit without skipping later base tracking', async () => {
  await withNovaResponses([
    payload(shipmentA),
    { body: { success: false, errors: ['unavailable'] } },
    payload(shipmentB),
    payload(shipmentA),
    payload([]),
  ], async (calls) => {
    const circuit = { failed: false }
    const first = await novaStatus('A', circuit)
    const second = await novaStatus('B', circuit)
    const nextRun = await novaStatus('C', { failed: false })
    assert(first.activeTtn === 'A' && second.activeTtn === 'B', 'circuit broke base tracking')
    assert(nextRun.activeTtn === 'C', 'new run did not retain base tracking')
    assert(
      calls.join(',') === [
        'TrackingDocument.getStatusDocuments',
        'AdditionalService.getRedirectionOrdersList',
        'TrackingDocument.getStatusDocuments',
        'TrackingDocument.getStatusDocuments',
        'AdditionalService.getRedirectionOrdersList',
      ].join(','),
      'redirect circuit did not skip the failed enrichment for the rest of the run',
    )
  })
})

Deno.test('a failed status request for redirected TTN keeps the base shipment active', async () => {
  await withNovaResponses([
    payload(shipmentA),
    payload({ DocumentNumber: 'A', ExpressWaybillNumber: 'B', CityRecipient: 'Львів', RecipientAddress: 'Відділення 2' }),
    { error: new Error('new TTN unavailable') },
  ], async () => {
    const result = await novaStatus('A')
    assert(result.activeTtn === 'A', 'unconfirmed redirected TTN became active')
    assert(result.status === shipmentA.Status, 'base status was lost after redirect enrichment failure')
  })
})

Deno.test('a confirmed Nova redirect promotes the new TTN', async () => {
  await withNovaResponses([
    payload(shipmentA),
    payload({ DocumentNumber: 'A', ExpressWaybillNumber: 'B', CityRecipient: 'Львів', RecipientAddress: 'Відділення 2' }),
    payload(shipmentB),
    payload([]),
  ], async () => {
    const result = await novaStatus('A')
    assert(result.activeTtn === 'B', 'confirmed redirected TTN did not become active')
    assert(result.relatedShipments?.some((shipment) => shipment.relation === 'redirect' && shipment.ttn === 'B'), 'redirect relation missing')
  })
})

Deno.test('a delivered redirected TTN determines the delivery status', async () => {
  await withNovaResponses([
    payload(shipmentA),
    payload({ DocumentNumber: 'A', ExpressWaybillNumber: 'B' }),
    payload({ ...shipmentB, Status: 'Отримано', StatusCode: '9' }),
    payload([]),
  ], async () => {
    const result = await novaStatus('A')
    assert(result.activeTtn === 'B', 'redirected TTN did not remain current')
    assert(result.normalizedStatus === 'delivered', 'original TTN blocked the delivered redirected TTN')
  })
})

Deno.test('LightReturnNumber remains a return relation', async () => {
  await withNovaResponses([
    payload({ ...shipmentA, LightReturnNumber: 'A' }),
    payload([]),
  ], async () => {
    const result = await novaStatus('B')
    assert(result.relation === 'return', 'LightReturnNumber was classified as redirect')
    assert(result.relatedShipments?.some((shipment) => shipment.relation === 'return'), 'return relation missing')
  })
})

Deno.test('Nova parcel locker shipment 20451562102796 reaches the 21 Oct reminder window', async () => {
  await withNovaResponses([
    payload({
      Status: 'Прибув у поштомат',
      StatusCode: '',
      DateScan: '17.10.2026 18:40:00',
      RecipientDateTime: '22.10.2026 18:40:00',
      WarehouseRecipient: 'Поштомат №44071',
      CityRecipient: 'Буча',
    }),
    payload([]),
  ], async () => {
    const result = await novaStatus('20451562102796')
    assert(result.normalizedStatus === 'ready_for_pickup', 'parcel locker is not ready for pickup')
    assert(result.final === false, 'parcel locker status was misclassified as delivered')
    assert(result.details?.trackingPickupArrivedAt === '17.10.2026 18:40:00', 'missing pickup scan')
    assert(result.details?.trackingDeliveredAt === '', 'future RecipientDateTime cannot masquerade as delivery')
    const deadline = automaticPickupDeadline({
      carrier: 'Нова пошта',
      ttn: '20451562102796',
      trackingNormalizedStatus: result.normalizedStatus,
      trackingPickupArrivedAt: result.details?.trackingPickupArrivedAt,
    })
    assert(deadline?.date === '2026-10-22', 'expected last collection date Oct 22')
  })
})

Deno.test('Nova confirmed delivered status records receipt timestamp', async () => {
  await withNovaResponses([
    payload({ Status: 'Отримано', StatusCode: '9',
      ActualDeliveryDate: '21.10.2026 10:00:00', RecipientDateTime: '22.10.2026 09:00:00' }),
    payload([]),
  ], async () => {
    const result = await novaStatus('20451562102796')
    assert(result.normalizedStatus === 'delivered', 'actual receipt must remain delivered')
    assert(result.details?.trackingDeliveredAt === '21.10.2026 10:00:00',
      'actual receipt must override estimated/recipient time')
  })
})

import { mergeTrackingDelivery, trackingChanged } from '../storage.ts'

Deno.test('Nova contact changes alone update recipient, ignoring masked, unrelated and return contacts', async () => {
  const ttn = '20450000000001'
  const row = { Number: ttn, StatusCode: '4', RecipientFullName: 'Test Person', PhoneRecipient: '380671234567' }
  await withNovaResponses([payload(row), payload([]), payload({ ...row, RecipientFullName: '***', PhoneRecipient: '38067***4567' }),
    payload([]), payload({ ...row, Number: '20450000000002' }), payload([])], async () => {
    const result = await novaStatus(ttn)
    const merge = (r: typeof result) => mergeTrackingDelivery({ ttn, recipient: 'Original' }, r, '2026-12-01T00:00:00Z')
    const saved = merge(result)
    assert(saved.recipient === 'Test Person' && saved.recipientPhone === row.PhoneRecipient, 'contact missing')
    assert(trackingChanged({ ...saved, recipient: 'Original' }, result), 'missed contact update')
    assert(merge({ ...result, relation: 'return' }).recipient === 'Original', 'return contact leaked')
    assert(merge(await novaStatus(ttn)).recipient === 'Original', 'masked name')
    assert(merge(await novaStatus(ttn)).recipient === 'Original', 'wrong TTN')
  })
})
