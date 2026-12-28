import { carrierKind } from './carrier-detection.ts'
import { record, text } from './normalize.ts'
import type {
  JsonRecord,
  RelatedShipment,
  ShipmentRelation,
  ShipmentSource,
  TrackingDestination,
  TrackingResult,
} from './types.ts'

function shipmentValue(value: unknown) {
  return text(value).replace(/\s/g, '').toLowerCase()
}

function normalizedText(value: unknown) {
  return text(value).replace(/\s+/g, ' ').toLowerCase()
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as JsonRecord)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableValue(entry)]),
  )
}

function sameValue(left: unknown, right: unknown) {
  return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right))
}

function pushUnique(values: string[], value: string) {
  const normalized = normalizedText(value)
  if (!normalized || values.some((item) => normalizedText(item) === normalized)) return values
  return [...values, value]
}

function currentAddress(delivery: JsonRecord) {
  return [text(delivery.city), text(delivery.address)].filter(Boolean).join(', ')
}

function historyRelationForTtn(delivery: JsonRecord, ttn: string) {
  const normalizedTtn = shipmentValue(ttn)
  if (!normalizedTtn || !Array.isArray(delivery.shipmentHistory)) return ''
  for (const rawEntry of delivery.shipmentHistory) {
    const entry = record(rawEntry)
    if (shipmentValue(entry.ttn) === normalizedTtn) return text(entry.relation)
  }
  return ''
}

function deliveryHasReturnInProgress(delivery: JsonRecord) {
  return delivery.trackingReturnInProgress === true || text(delivery.trackingNormalizedStatus) === 'returning'
}

function resultIsReturnShipment(delivery: JsonRecord, result: TrackingResult) {
  const activeTtn = text(result.activeTtn) || text(delivery.ttn)
  if (!activeTtn) return false
  if (result.relation === 'return') return true
  if (historyRelationForTtn(delivery, activeTtn) === 'return') return true
  if (
    result.relatedShipments?.some(
      (shipment) => shipmentValue(shipment.ttn) === shipmentValue(activeTtn) && shipment.relation === 'return',
    )
  )
    return true
  return (
    shipmentValue(activeTtn) === shipmentValue(delivery.ttn) &&
    (deliveryHasReturnInProgress(delivery) || delivery.trackingReturnArrived === true)
  )
}

function nextReturnArrived(delivery: JsonRecord, result: TrackingResult) {
  return (
    ['returned', 'delivered'].includes(result.normalizedStatus) &&
    resultIsReturnShipment(delivery, result)
  )
}

function nextReturnInProgress(delivery: JsonRecord, result: TrackingResult) {
  if (nextReturnArrived(delivery, result)) return false
  if (['returned', 'delivered'].includes(result.normalizedStatus)) return false
  return resultIsReturnShipment(delivery, result) || result.normalizedStatus === 'returning'
}

function nextBuyerReceived(delivery: JsonRecord, result: TrackingResult) {
  // A former typo-level classification of "Очікує на отримання" as delivered
  // must not permanently set buyer_received=true when a newer authoritative
  // carrier poll says the parcel is still ready for pickup.
  const previous = text(delivery.trackingStatus).toLowerCase()
  const formerWaitingMisclassification =
    /очіку(?:є|ють)\s+(?:на\s+)?отриман|ожида(?:ет|ют)\s+получен/.test(previous)
  if (formerWaitingMisclassification && result.normalizedStatus === 'ready_for_pickup')
    return false
  return (
    delivery.trackingBuyerReceived === true ||
    (result.normalizedStatus === 'delivered' && !resultIsReturnShipment(delivery, result))
  )
}

function deliveryHasReturnContext(delivery: JsonRecord) {
  return (
    deliveryHasReturnInProgress(delivery) ||
    delivery.trackingReturnArrived === true ||
    historyRelationForTtn(delivery, text(delivery.ttn)) === 'return'
  )
}

function destinationForTrackingUpdate(delivery: JsonRecord, result: TrackingResult) {
  if (
    deliveryHasReturnContext(delivery) &&
    result.normalizedStatus !== 'returning' &&
    !['redirect', 'return'].includes(result.relation ?? '')
  ) {
    return undefined
  }
  return result.destination
}

function destinationChanged(delivery: JsonRecord, destination?: TrackingDestination) {
  if (!destination) return false
  if (destination.city && normalizedText(destination.city) !== normalizedText(delivery.city)) return true
  if (destination.address && normalizedText(destination.address) !== normalizedText(delivery.address)) return true
  if (
    destination.branchNumber &&
    normalizedText(destination.branchNumber) !== normalizedText(delivery.trackingDestinationBranchNumber)
  ) return true
  if (
    destination.locationCode &&
    normalizedText(destination.locationCode) !== normalizedText(delivery.trackingDestinationLocationCode)
  ) return true
  if (
    destination.postalCode &&
    normalizedText(destination.postalCode) !== normalizedText(delivery.trackingDestinationPostalCode)
  ) return true
  return false
}

function destinationHistoryChanged(delivery: JsonRecord, destination?: TrackingDestination) {
  if (!destination) return false
  if (destination.city && normalizedText(destination.city) !== normalizedText(delivery.city)) return true
  if (destination.address && normalizedText(destination.address) !== normalizedText(delivery.address)) return true
  for (const [nextKey, currentKey] of [
    ['branchNumber', 'trackingDestinationBranchNumber'],
    ['locationCode', 'trackingDestinationLocationCode'],
    ['postalCode', 'trackingDestinationPostalCode'],
  ] as const) {
    const current = normalizedText(delivery[currentKey])
    const next = normalizedText(destination[nextKey])
    if (current && next && current !== next) return true
  }
  return false
}

function relatedShipmentsValue(shipments: RelatedShipment[] | undefined) {
  return (shipments ?? []).map((shipment) => ({
    ttn: shipmentValue(shipment.ttn),
    relation: shipment.relation,
    relatedTtn: shipmentValue(shipment.relatedTtn),
    destination: shipment.destination ?? null,
  }))
}

function historyRelationPriority(value: unknown) {
  switch (text(value)) {
    case 'original':
      return 5
    case 'redirect':
    case 'return':
      return 4
    case 'replacement':
      return 3
    default:
      return 1
  }
}

function mergeHistoryRows(current: JsonRecord, incoming: JsonRecord) {
  const incomingIsPreferred =
    historyRelationPriority(incoming.relation) > historyRelationPriority(current.relation)
  const preferred = incomingIsPreferred ? incoming : current
  const fallback = incomingIsPreferred ? current : incoming
  return {
    ...fallback,
    ...preferred,
    firstSeenAt: text(current.firstSeenAt) || text(incoming.firstSeenAt),
    lastSeenAt: text(incoming.lastSeenAt) || text(current.lastSeenAt),
  }
}

function normalizeHistoryRows(value: unknown) {
  const rows = Array.isArray(value) ? value.map(record).filter((entry) => text(entry.ttn)) : []
  const normalized: JsonRecord[] = []
  const indexByTtn = new Map<string, number>()
  for (const entry of rows) {
    const ttn = shipmentValue(entry.ttn)
    if (!ttn) continue
    const existingIndex = indexByTtn.get(ttn)
    if (existingIndex === undefined) {
      indexByTtn.set(ttn, normalized.length)
      normalized.push(entry)
      continue
    }
    normalized[existingIndex] = mergeHistoryRows(normalized[existingIndex]!, entry)
  }
  return normalized
}

function hasDuplicateHistoryTtn(value: unknown) {
  if (!Array.isArray(value)) return false
  const seen = new Set<string>()
  for (const rawEntry of value) {
    const ttn = shipmentValue(record(rawEntry).ttn)
    if (!ttn) continue
    if (seen.has(ttn)) return true
    seen.add(ttn)
  }
  return false
}

function historyRows(value: unknown) {
  return normalizeHistoryRows(value)
}

function appendHistoryEntry(history: JsonRecord[], entry: JsonRecord, seenAt: string) {
  if (!text(entry.ttn)) return history
  const normalized: JsonRecord = {
    ttn: text(entry.ttn),
    carrier: text(entry.carrier),
    relation: text(entry.relation) || 'unknown',
    source: text(entry.source) || 'carrier_api',
    firstSeenAt: text(entry.firstSeenAt) || seenAt,
    lastSeenAt: seenAt,
  }
  for (const key of ['relatedTtn', 'city', 'address', 'branchNumber', 'locationCode', 'postalCode']) {
    const value = text(entry[key])
    if (value) normalized[key] = value
  }
  return normalizeHistoryRows([...history, normalized])
}

function snapshotEntry(
  delivery: JsonRecord,
  relation: ShipmentRelation,
  source: ShipmentSource,
  seenAt: string,
  relatedTtn = '',
): JsonRecord {
  return {
    ttn: text(delivery.ttn),
    carrier: text(delivery.carrier),
    relation,
    relatedTtn,
    city: text(delivery.city),
    address: text(delivery.address),
    branchNumber: text(delivery.trackingDestinationBranchNumber),
    locationCode: text(delivery.trackingDestinationLocationCode),
    postalCode: text(delivery.trackingDestinationPostalCode),
    source,
    firstSeenAt: seenAt,
    lastSeenAt: seenAt,
  }
}

function relatedEntry(
  delivery: JsonRecord,
  shipment: RelatedShipment,
  source: ShipmentSource,
  seenAt: string,
): JsonRecord {
  return {
    ttn: shipment.ttn,
    carrier: text(delivery.carrier),
    relation: shipment.relation,
    relatedTtn: shipment.relatedTtn,
    city: shipment.destination?.city,
    address: shipment.destination?.address,
    branchNumber: shipment.destination?.branchNumber,
    locationCode: shipment.destination?.locationCode,
    postalCode: shipment.destination?.postalCode,
    source,
    firstSeenAt: seenAt,
    lastSeenAt: seenAt,
  }
}

export function sameShipment(left: JsonRecord, right: JsonRecord) {
  return shipmentValue(left.ttn) === shipmentValue(right.ttn) && carrierKind(left) === carrierKind(right)
}

function recipientPatch(delivery: JsonRecord, result: TrackingResult): JsonRecord {
  const patch: JsonRecord = {}
  if (!result.recipientContact || !result.activeTtn || result.provider !== 'nova_poshta_api' ||
      resultIsReturnShipment(delivery, result) || ['returned', 'returning', 'deleted'].includes(result.normalizedStatus)) return patch
  for (const [field, marker] of [['recipient', 'trackingRecipientTtn'], ['recipientPhone', 'trackingPhoneTtn']] as const) {
    const value = result.recipientContact[field]
    if (value && (delivery[field] !== value || delivery[marker] !== result.activeTtn)) {
      patch[field] = value
      patch[marker] = result.activeTtn
    }
  }
  return patch
}

export function trackingChanged(delivery: JsonRecord, result: TrackingResult) {
  if (Object.keys(recipientPatch(delivery, result)).length) return true
  if (result.provider === 'nova_poshta_api' && result.source === 'carrier_api' && result.normalizedStatus === 'deleted' && text(delivery.ttn) &&
    (!result.activeTtn || shipmentValue(result.activeTtn) === shipmentValue(delivery.ttn))) return true
  if (hasDuplicateHistoryTtn(delivery.shipmentHistory)) return true
  if (text(delivery.ttn) && !historyRows(delivery.shipmentHistory).length) return true
  if (nextReturnArrived(delivery, result) !== (delivery.trackingReturnArrived === true)) return true
  if (nextReturnInProgress(delivery, result) !== (delivery.trackingReturnInProgress === true))
    return true
  if (nextBuyerReceived(delivery, result) !== (delivery.trackingBuyerReceived === true)) return true
  if (result.status !== text(delivery.trackingStatus)) return true
  if (result.normalizedStatus !== text(delivery.trackingNormalizedStatus)) return true
  if (result.activeTtn && shipmentValue(result.activeTtn) !== shipmentValue(delivery.ttn)) return true
  if (destinationChanged(delivery, destinationForTrackingUpdate(delivery, result))) return true
  if (
    result.relatedShipments &&
    !sameValue(relatedShipmentsValue(result.relatedShipments), delivery.trackingRelatedShipments ?? [])
  ) return true
  if (result.events && !sameValue(result.events, delivery.trackingEvents ?? [])) return true
  for (const [key, value] of Object.entries(result.details ?? {})) {
    if (value !== undefined && !sameValue(value, delivery[key])) return true
  }
  return false
}

export function mergeTrackingDelivery(
  currentDelivery: JsonRecord,
  result: TrackingResult,
  changedAt: string,
  baselineSource: Extract<ShipmentSource, 'marketplace' | 'manual'> = 'marketplace',
) {
  const nextDelivery: JsonRecord = { ...currentDelivery, ...recipientPatch(currentDelivery, result) }
  const oldTtn = text(currentDelivery.ttn)
  const oldAddress = currentAddress(currentDelivery)
  const activeTtn = text(result.activeTtn) || oldTtn
  const source = result.source ?? 'carrier_api'
  const destination = destinationForTrackingUpdate(currentDelivery, result)
  const returnArrived = nextReturnArrived(currentDelivery, result)
  const returnInProgress = nextReturnInProgress(currentDelivery, result)
  const buyerReceived = nextBuyerReceived(currentDelivery, result)
  const ttnChanged = Boolean(activeTtn) && shipmentValue(activeTtn) !== shipmentValue(oldTtn)
  const addressChanged = destinationHistoryChanged(currentDelivery, destination)
  const statusChanged =
    result.status !== text(currentDelivery.trackingStatus) ||
    result.normalizedStatus !== text(currentDelivery.trackingNormalizedStatus)

  let history = historyRows(currentDelivery.shipmentHistory)
  if (oldTtn && !history.length) {
    history = appendHistoryEntry(
      history,
      snapshotEntry(currentDelivery, 'original', baselineSource, changedAt),
      changedAt,
    )
  } else if (oldTtn && (ttnChanged || addressChanged)) {
    const existingCurrent = [...history].reverse().find((entry) => shipmentValue(entry.ttn) === shipmentValue(oldTtn))
    history = appendHistoryEntry(
      history,
      snapshotEntry(
        currentDelivery,
        (text(existingCurrent?.relation) as ShipmentRelation) || 'original',
        (text(existingCurrent?.source) as ShipmentSource) || baselineSource,
        changedAt,
        text(existingCurrent?.relatedTtn),
      ),
      changedAt,
    )
  }

  for (const shipment of result.relatedShipments ?? []) {
    history = appendHistoryEntry(history, relatedEntry(currentDelivery, shipment, source, changedAt), changedAt)
  }

  if (ttnChanged && oldTtn) {
    nextDelivery.ttnHistory = pushUnique(
      Array.isArray(currentDelivery.ttnHistory) ? currentDelivery.ttnHistory.map(text).filter(Boolean) : [],
      oldTtn,
    )
  }
  if ((ttnChanged || addressChanged) && oldAddress) {
    nextDelivery.addressHistory = pushUnique(
      Array.isArray(currentDelivery.addressHistory) ? currentDelivery.addressHistory.map(text).filter(Boolean) : [],
      oldAddress,
    )
  }

  if (ttnChanged || addressChanged) {
    // Arrival from the previous consignment must not leak into a redirect
    // or return shipment with a different TTN.
    delete nextDelivery.trackingPickupArrivedAt
    delete nextDelivery.trackingVerifiedLastPickupAt
    delete nextDelivery.trackingVerifiedLastPickupSource
    delete nextDelivery.trackingPickupLocationType
  }
  if (activeTtn) nextDelivery.ttn = activeTtn
  if (destination?.city) {
    nextDelivery.city = destination.city
    nextDelivery.trackingDestinationCity = destination.city
  }
  if (destination?.address) {
    nextDelivery.address = destination.address
    nextDelivery.trackingDestinationAddress = destination.address
  }
  if (destination?.branchNumber)
    nextDelivery.trackingDestinationBranchNumber = destination.branchNumber
  if (destination?.locationCode)
    nextDelivery.trackingDestinationLocationCode = destination.locationCode
  if (destination?.postalCode)
    nextDelivery.trackingDestinationPostalCode = destination.postalCode

  if (activeTtn && (ttnChanged || addressChanged || result.relation)) {
    const currentRelated = (result.relatedShipments ?? []).find(
      (shipment) => shipmentValue(shipment.ttn) === shipmentValue(activeTtn),
    )
    const relation = result.relation ?? currentRelated?.relation ?? 'unknown'
    const currentSnapshot: JsonRecord = {
      ttn: activeTtn,
      carrier: text(currentDelivery.carrier),
      relation,
      relatedTtn: currentRelated?.relatedTtn || (ttnChanged ? oldTtn : ''),
      city: text(destination?.city) || text(nextDelivery.city),
      address: text(destination?.address) || text(nextDelivery.address),
      branchNumber: text(destination?.branchNumber) || text(nextDelivery.trackingDestinationBranchNumber),
      locationCode: text(destination?.locationCode) || text(nextDelivery.trackingDestinationLocationCode),
      postalCode: text(destination?.postalCode) || text(nextDelivery.trackingDestinationPostalCode),
      source,
      firstSeenAt: changedAt,
      lastSeenAt: changedAt,
    }
    history = appendHistoryEntry(history, currentSnapshot, changedAt)
  }
  if (history.length) nextDelivery.shipmentHistory = history

  nextDelivery.trackingStatus = result.status
  nextDelivery.trackingNormalizedStatus = result.normalizedStatus
  nextDelivery.trackingReturnInProgress = returnInProgress
  nextDelivery.trackingReturnArrived = returnArrived
  nextDelivery.trackingBuyerReceived = buyerReceived
  nextDelivery.trackingProvider = result.provider ?? carrierKind(currentDelivery)
  nextDelivery.trackingSource = source === 'public_tracking' ? 'public_tracking' : 'official_api'
  nextDelivery.trackingDataChangedAt = changedAt
  if (statusChanged) nextDelivery.trackingStatusChangedAt = changedAt
  if (result.relatedShipments)
    nextDelivery.trackingRelatedShipments = relatedShipmentsValue(result.relatedShipments)
  if (result.events) nextDelivery.trackingEvents = result.events
  if (result.details) {
    for (const [key, value] of Object.entries(result.details)) {
      if (value !== undefined) nextDelivery[key] = value
    }
  }
  if (result.provider === 'nova_poshta_api' && result.source === 'carrier_api' && result.normalizedStatus === 'deleted' &&
    oldTtn && shipmentValue(activeTtn) === shipmentValue(oldTtn)) {
    if (!history.some((entry) => shipmentValue(entry.ttn) === shipmentValue(oldTtn))) {
      nextDelivery.shipmentHistory = appendHistoryEntry(history, snapshotEntry(currentDelivery, 'original', baselineSource, changedAt), changedAt)
    }
    nextDelivery.trackingDeletedTtn = oldTtn
    nextDelivery.ttnHistory = pushUnique(Array.isArray(nextDelivery.ttnHistory) ? nextDelivery.ttnHistory.map(text).filter(Boolean) : [], oldTtn)
    nextDelivery.ttn = ''
    nextDelivery.status = 'Запланировано'
    for (const key of ['trackingStatus', 'trackingNormalizedStatus', 'trackingStatusCode', 'trackingEventAt', 'trackingEvents', 'trackingBuyerReceived', 'trackingReturnInProgress', 'trackingReturnArrived', 'printedAt', 'printCheckedAt', 'labelEmailSentAt', 'labelEmailSentTtn', 'labelEmailMessageId']) delete nextDelivery[key]
  }
  return nextDelivery
}
