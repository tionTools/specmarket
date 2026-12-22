import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { carrierKind } from './carrier-detection.ts'
import { meestStatus } from './carriers/meest.ts'
import { novaStatus, type NovaRedirectCircuit } from './carriers/nova-poshta.ts'
import { rozetkaStatus } from './carriers/rozetka-delivery.ts'
import { ukrposhtaStatus } from './carriers/ukrposhta.ts'
import { shouldWaivePromPromoShippingForUnclaimedReturn } from '../_shared/prom-delivery.ts'
import { isFinal, record, text } from './normalize.ts'
import { readCurrentDeliveries } from './current-deliveries.ts'
import { upsertTrackingStateBatches, type TrackingStateUpdate } from './state-batch.ts'
import {
  bulkTrackingEnabledFromRows,
  bulkTrackingPlatformOrFilter,
  shouldBulkTrackPlatform,
} from './marketplace-pause.ts'
import { mergeTrackingDelivery, sameShipment, trackingChanged } from './storage.ts'
import { automaticPickupDeadline, shouldSyncAutomaticPickupReminder, type PersistedPickupReminder } from './pickup-reminders.ts'
import type { CarrierKind, JsonRecord, TrackingResult, WorkerResult } from './types.ts'

const finalOrderStatuses = '(Виконано,Закрыт,Закрито,Скасовано,Возврат,MoneyRefundSuccess,canceled,completed,delivered)'

type TrackingOrderRow = {
  id: string
  external_id: unknown
  platform: unknown
  status: unknown
  shipping: unknown
  delivery: unknown
}
type TrackingStateRow = { order_id: string; last_checked_at: unknown; details?: unknown }

function currentKyiv() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date())
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  return { hour: value('hour'), minute: value('minute') }
}

function intervalMinutes() {
  const { hour } = currentKyiv()
  if (hour < 7) return 0
  if (hour >= 9 && hour < 16) return 15
  return hour < 21 ? 30 : 60
}

function hasActiveTracking(delivery: JsonRecord) {
  const normalizedStatus = text(delivery.trackingNormalizedStatus)
  if (carrierKind(delivery) === 'nova' && normalizedStatus === 'deleted' && text(delivery.ttn)) return true
  return needsMeestReturnCorrection(delivery) ||
    (Boolean(normalizedStatus) && !['delivered', 'returned', 'cancelled', 'deleted'].includes(normalizedStatus))
}

export function needsMeestReturnCorrection(delivery: JsonRecord) {
  return carrierKind(delivery) === 'meest' &&
    text(delivery.trackingStatusCode) === '1521' &&
    text(delivery.trackingNormalizedStatus) === 'returned' &&
    delivery.trackingReturnArrived !== true
}

function isDue(delivery: JsonRecord, lastCheckedAt: unknown, minutes: number, now: number) {
  if (
    !minutes ||
    !text(delivery.ttn) ||
    (!hasActiveTracking(delivery) && (isFinal(text(delivery.trackingStatus)) || isFinal(text(delivery.status))))
  )
    return false
  const checked = Date.parse(text(lastCheckedAt))
  return !Number.isFinite(checked) || now - checked >= minutes * 60_000
}

async function getTrackingStatus(delivery: JsonRecord, novaRedirectCircuit: NovaRedirectCircuit): Promise<TrackingResult> {
  const ttn = text(delivery.ttn)
  switch (carrierKind(delivery)) {
    case 'nova': return novaStatus(ttn, novaRedirectCircuit)
    case 'meest': return meestStatus(ttn)
    case 'rozetka': return rozetkaStatus(ttn)
    case 'ukrposhta': return ukrposhtaStatus(ttn)
    default: throw new Error('Неподдерживаемый перевозчик')
  }
}

export async function runTrackingWorker(
  admin: SupabaseClient,
  forced: boolean,
  orderId?: string,
): Promise<WorkerResult> {
  const minutes = intervalMinutes()
  if (!forced && !minutes) return { body: { ok: true, skipped: 'night', checked: 0, updated: 0 } }

  const now = new Date()
  let bulkTrackingEnabled: ReturnType<typeof bulkTrackingEnabledFromRows> | null = null
  if (!orderId) {
    const { data: settings, error: settingsError } = await admin
      .from('crm_marketplace_settings')
      .select('platform, enabled')
    if (settingsError) {
      return { status: 503, body: { ok: false, message: 'Не удалось проверить настройки маркетплейсов.' } }
    }
    try {
      bulkTrackingEnabled = bulkTrackingEnabledFromRows(settings ?? [])
    } catch {
      return { status: 503, body: { ok: false, message: 'Настройки маркетплейсов неполные или некорректные.' } }
    }
  }
  let ordersQuery = admin.from('crm_orders').select('id, external_id, platform, status, shipping, delivery')
  if (orderId) {
    ordersQuery = ordersQuery.eq('id', orderId)
  } else {
    ordersQuery = ordersQuery
      .or(`status.not.in.${finalOrderStatuses},and(delivery->>trackingNormalizedStatus.not.is.null,delivery->>trackingNormalizedStatus.not.in.(delivered,returned,cancelled,deleted)),and(delivery->>trackingStatusCode.eq.1521,delivery->>trackingNormalizedStatus.eq.returned,delivery->>trackingReturnArrived.eq.false)`)
      .not('delivery->>ttn', 'is', null)
    const platformFilter = bulkTrackingPlatformOrFilter(bulkTrackingEnabled!)
    if (platformFilter) ordersQuery = ordersQuery.or(platformFilter)
  }
  const { data: rows, error } = await ordersQuery
  if (error) return { status: 500, body: { ok: false, message: error.message } }
  const orderRows = ((rows ?? []) as TrackingOrderRow[]).filter((row) =>
    orderId ? true : shouldBulkTrackPlatform(row.platform, bulkTrackingEnabled!),
  )
  const ids = orderRows.map((row) => row.id)
  const { data: states, error: statesError } = ids.length
    ? await admin.from('crm_delivery_tracking_state').select('order_id, last_checked_at, details').in('order_id', ids)
    : { data: [], error: null }
  if (statesError) return { status: 500, body: { ok: false, message: statesError.message } }
  const { data: existingReminders, error: reminderReadError } = ids.length
    ? await admin.from('crm_pickup_reminders')
      .select('order_id,ttn,deadline,source').in('order_id', ids)
    : { data: [], error: null }
  if (reminderReadError)
    return { status: 500, body: { ok: false, message: reminderReadError.message } }
  const savedReminderByOrder = new Map<string, PersistedPickupReminder>(
    (existingReminders ?? []).map((row) => [
      String(row.order_id),
      { ttn: text(row.ttn), deadline: text(row.deadline), source: text(row.source) },
    ]),
  )
  const trackingStates = (states ?? []) as TrackingStateRow[]
  const stateByOrder = new Map(trackingStates.map((state) => [state.order_id, state]))
  let checked = 0
  let updated = 0
  let failed = 0
  const pendingSuccessStates: TrackingStateUpdate[] = []
  const pendingErrorStates: TrackingStateUpdate[] = []
  const upsertStates = async (updates: TrackingStateUpdate[]) => {
    const { error } = await admin.from('crm_delivery_tracking_state').upsert(updates)
    return { error }
  }
  async function flushTrackingStates() {
    failed += await upsertTrackingStateBatches(pendingSuccessStates.splice(0), upsertStates)
    failed += await upsertTrackingStateBatches(pendingErrorStates.splice(0), upsertStates)
  }
  const novaRedirectCircuit: NovaRedirectCircuit = { failed: false }
  const eligibleRows: Array<{ row: TrackingOrderRow; delivery: JsonRecord; carrier: CarrierKind }> = []
  for (const row of orderRows) {
    const delivery = record(row.delivery)
    const carrier: CarrierKind = carrierKind(delivery)
    const trackable = Boolean(text(delivery.ttn)) && (hasActiveTracking(delivery) || (!isFinal(text(delivery.trackingStatus)) && !isFinal(text(delivery.status))))
    if (
      !carrier ||
      (!orderId && !forced && !isDue(delivery, stateByOrder.get(row.id)?.last_checked_at, minutes, now.getTime())) ||
      (!orderId && forced && !trackable) ||
      (orderId && !text(delivery.ttn))
    )
      continue
    eligibleRows.push({ row, delivery, carrier })
  }

  // Fetch live carrier results first, then re-read current delivery data once per batch.
  // The comparison below prevents a stale tracking result from applying to a replaced TTN.
  for (let start = 0; start < eligibleRows.length; start += 25) {
    const batch = eligibleRows.slice(start, start + 25)
    const results: Array<{ result?: TrackingResult; error?: unknown }> = []
    for (const { delivery } of batch) {
      try {
        results.push({ result: await getTrackingStatus(delivery, novaRedirectCircuit) })
      } catch (error) {
        results.push({ error })
      }
    }
    const current = await readCurrentDeliveries(
      batch.map(({ row }) => row.id),
      async (ids) => {
        const { data, error } = await admin
          .from('crm_orders')
          .select('id, platform, status, shipping, delivery')
          .in('id', ids)
        return { data, error }
      },
    )
    for (const [index, { row, delivery, carrier }] of batch.entries()) {
      const lookupError = current.errors.get(row.id)
      if (lookupError) {
        failed += 1
        continue
      }
      if (!current.deliveries.has(row.id)) continue
      const currentDelivery = record(current.deliveries.get(row.id))
      const currentRow = current.rows.get(row.id)
      if (!currentRow || !sameShipment(delivery, currentDelivery)) continue
      const outcome = results[index]!
      if (outcome.error !== undefined) {
        failed += 1
        pendingErrorStates.push({
          order_id: row.id, last_checked_at: now.toISOString(),
          last_error: outcome.error instanceof Error ? outcome.error.message : 'Ошибка tracking',
          provider: carrier || null, updated_at: now.toISOString(),
        })
        continue
      }
      const result = outcome.result!
      try {
        if (sameShipment(currentDelivery, delivery)
          && (!result.destination?.address || text(result.destination.address) === text(currentDelivery.address))
          && currentDelivery.trackingPickupArrivedAt
          && result.details?.trackingPickupArrivedAt) {
          // An additional scan in the pickup warehouse must not restart
          // storage counting on each tracking poll.
          result.details.trackingPickupArrivedAt = currentDelivery.trackingPickupArrivedAt
        }
        const changed = trackingChanged(currentDelivery, result)
        const nextDelivery = changed ? mergeTrackingDelivery(
          currentDelivery,
          result,
          now.toISOString(),
          text(row.external_id) ? 'marketplace' : 'manual',
        ) : currentDelivery
        const state: TrackingStateUpdate = {
          order_id: row.id, last_checked_at: now.toISOString(), last_error: null,
          provider: result.provider ?? carrier, details: result.details ?? null, updated_at: now.toISOString(),
        }
        checked += 1
        if (changed) {
          // Release only the confirmed deleted waybill's reservation. A new reservation must never be removed.
          if (result.provider === 'nova_poshta_api' && result.source === 'carrier_api' &&
            result.normalizedStatus === 'deleted' && !text(nextDelivery.ttn) && text(currentDelivery.ttn)) {
            const { error: releaseError } = await admin.from('crm_nova_waybills').delete()
              .eq('order_id', row.id).eq('ttn', text(currentDelivery.ttn))
            if (releaseError) throw releaseError
          }
          const waivePromoShipping = shouldWaivePromPromoShippingForUnclaimedReturn({
            platform: text(currentRow.platform),
            orderStatus: text(currentRow.status),
            delivery: nextDelivery,
          })
          if (waivePromoShipping) nextDelivery.promPromoShippingWaived = true
          const update = waivePromoShipping
            ? { delivery: nextDelivery, shipping: 0 }
            : { delivery: nextDelivery }
          const { error: updateError } = await admin.from('crm_orders').update(update).eq('id', row.id)
          if (updateError) throw updateError
          updated += 1
        }
        const computedDeadline = automaticPickupDeadline(nextDelivery)
        const reminderKey = computedDeadline
          ? [text(nextDelivery.ttn), computedDeadline.date, computedDeadline.basis].join(':')
          : ''
        const priorKey = text(record(stateByOrder.get(row.id)?.details).pickupReminderKey)
        if (computedDeadline && shouldSyncAutomaticPickupReminder(
          computedDeadline, text(nextDelivery.ttn), priorKey, savedReminderByOrder.get(row.id),
        )) {
          const { error: reminderError } = await admin.rpc('crm_sync_pickup_reminder_auto', {
            p_order_id: row.id,
            p_ttn: text(nextDelivery.ttn),
            p_deadline: computedDeadline.date,
            p_carrier: computedDeadline.carrier,
          })
          if (reminderError) throw reminderError
        }
        state.details = { ...result.details, pickupReminderKey: reminderKey }
        pendingSuccessStates.push(state)
      } catch (error) {
        failed += 1
        pendingErrorStates.push({
          order_id: row.id, last_checked_at: now.toISOString(),
          last_error: error instanceof Error ? error.message : 'Ошибка tracking',
          provider: carrier || null, updated_at: now.toISOString(),
        })
      }
    }
    await flushTrackingStates()
  }
  await flushTrackingStates()
  if (failed > 0) console.error(`Delivery tracking failed: ${failed} operations; see tracking state and invocation result.`)
  return { body: { ok: true, ...(forced ? { forced: true } : { intervalMinutes: minutes }), checked, updated, failed } }
}
