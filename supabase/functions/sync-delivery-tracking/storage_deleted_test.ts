import { mergeTrackingDelivery, trackingChanged } from './storage.ts'
import type { TrackingResult } from './types.ts'

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

const delivery = { ttn: '20000000000001', carrier: 'Новая почта', city: 'Тестове місто', address: '1',
  trackingStatus: 'Видалено', trackingNormalizedStatus: 'deleted', printedAt: 'old' }
const deleted: TrackingResult = { status: 'Видалено', normalizedStatus: 'deleted', final: true,
  provider: 'nova_poshta_api', source: 'carrier_api', activeTtn: delivery.ttn }

Deno.test('confirmed Nova deletion retires current TTN even if status was already saved', () => {
  assert(trackingChanged(delivery, deleted), 'retirement must trigger an update')
  const next = mergeTrackingDelivery(delivery, deleted, '2026-12-22T14:00:00Z')
  assert(next.ttn === '' && next.trackingDeletedTtn === delivery.ttn, 'current TTN was not retired')
  assert(Array.isArray(next.ttnHistory) && next.ttnHistory.includes(delivery.ttn), 'TTN history lost')
  assert(Array.isArray(next.shipmentHistory) && next.shipmentHistory.length === 1, 'shipment snapshot lost')
  assert(!next.trackingStatus && !next.printedAt, 'stale status or print marker retained')
  assert(next.city === delivery.city && next.address === delivery.address, 'destination lost')
})

Deno.test('unconfirmed or different shipment deletion does not retire current TTN', () => {
  for (const result of [{ ...deleted, source: 'public_tracking' as const },
    { ...deleted, activeTtn: '20000000000002' }, { ...deleted, normalizedStatus: 'cancelled' as const }]) {
    assert(mergeTrackingDelivery(delivery, result, 'now').ttn !== '', 'unconfirmed TTN was retired')
  }
})
