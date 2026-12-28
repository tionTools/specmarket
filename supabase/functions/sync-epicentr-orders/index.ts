import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { epicentrCancellationTtn } from './cancellation.ts'
import { epicentrShipping } from './shipping.ts'
import { loadUsdRateSchedule, usdRateForDate } from '../_shared/currency-rate.ts'
import { findPlatformPriceCostSnapshot, loadPlatformPriceCostSnapshots, resolvedOrderItemCost } from '../_shared/price-cost.ts'
import {
  epicentrFamilyIdentity,
  loadMarketplaceFamilyMappings,
  mappedLegacyKeys,
  promoteFamilyPriceLink,
  rememberMarketplaceFamily,
} from '../_shared/marketplace-family.ts'
import { marketplaceMatchesCarrierDelivery, marketplaceMustKeepCarrierDelivery, marketplaceReplacementHistory } from '../_shared/delivery-history.ts'
import { paymentDetails } from '../_shared/payment-details.ts'
import { loadMarketplaceOrderSyncContext } from '../_shared/marketplace-order-sync-context.ts'
import {
  loadMarketplaceSyncAccess,
  marketplacePausedResponse,
  marketplaceSettingsUnavailableResponse,
  shouldSkipMarketplaceSync,
} from '../_shared/marketplace-sync-settings.ts'
import { excludeDeletedMarketplaceOrders } from '../_shared/deleted-marketplace-orders.ts'
import {
  epicentrConfirmationStatus,
  epicentrOrderStatus,
  isAcceptedMarketplaceStatus,
  isNewMarketplaceStatus,
  normalizeExternalIds,
} from '../_shared/marketplace-accept.ts'
import { epicentrStatusName } from './status.ts'

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
  return JSON.stringify(value)
}
async function sourceHash(value: unknown) {
  const bytes = new TextEncoder().encode(stableStringify(value))
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
const same = (left: unknown, right: unknown) => stableStringify(left) === stableStringify(right)

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

type EpicentrOrder = {
  id: string
  externalId?: string | null
  number: string
  createdAt: string
  statusCode: string
  comment?: string
  subtotal: number
  payed: boolean
  items: Array<{
    offerId: string
    title: string
    image?: string
    quantity: number
    price: number
  }>
  address?: {
    firstName?: string
    lastName?: string
    patronymic?: string
    phone?: string
    email?: string
    isAlternateRecipient?: boolean
    address?: unknown
    city?: unknown
    recipient?: { firstName?: string; lastName?: string; patronymic?: string; phone?: string }
    shipment?: {
      provider?: string
      paymentProvider?: string
      paymentStatus?: string
      status?: string
      statusCode?: string
      shipmentStatus?: string
      number?: string
      address?: unknown
      settlement?: unknown
      city?: unknown
      office?: unknown
      settlementId?: string
      officeId?: string
      deliveryPrice?: number
      isFree?: boolean
    }
  }
}

function formatOrderDate(value: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(new Date(value))
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return `${get('day')}.${get('month')}.${get('year')}`
}

function formatOrderTime(value: string) {
  return new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(value))
}

function fullName(person?: { firstName?: string; lastName?: string; patronymic?: string }) {
  return [person?.lastName, person?.firstName, person?.patronymic].filter(Boolean).join(' ')
}

function readableText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  const preferred = ['title', 'name', 'label', 'number', 'officeNumber', 'address', 'street', 'fullName']
  const result = preferred.map((key) => readableText(record[key])).filter(Boolean)
  if (result.length) return result.join(', ')
  return Object.values(record)
    .filter((item) => typeof item === 'string' || typeof item === 'number')
    .map(String)
    .join(', ')
}

function firstNonEmptyText(...values: unknown[]) {
  for (const value of values) {
    const candidate = readableText(value).trim()
    if (candidate) return candidate
  }
  return ''
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function preserveTracking(
  delivery: Record<string, unknown>,
  carrier: string,
  ttn: string,
  destination: { city: string; address: string },
): Record<string, unknown> {
  if (!marketplaceMatchesCarrierDelivery(delivery, carrier, ttn))
    return marketplaceReplacementHistory(delivery, carrier, ttn, destination)
  const keepCarrierDelivery = marketplaceMustKeepCarrierDelivery(delivery, carrier, ttn)
  const preserved = Object.fromEntries(
    Object.entries(delivery).filter(([key, value]) =>
      (key.startsWith('tracking') && !['trackingLastCheckedAt', 'trackingLastError'].includes(key) && value !== undefined) ||
      (['shipmentHistory', 'ttnHistory', 'addressHistory'].includes(key) && value !== undefined),
    ),
  )
  if (keepCarrierDelivery) {
    preserved.ttn = delivery.ttn
    preserved.city = delivery.city
    preserved.address = delivery.address
  } else {
    if (readableText(delivery.trackingDestinationCity)) preserved.city = delivery.city
    if (readableText(delivery.trackingDestinationAddress)) preserved.address = delivery.address
  }
  const currentTtn = String(delivery.ttn ?? '').replace(/\s/g, '')
  if (currentTtn && currentTtn === delivery.trackingRecipientTtn && delivery.recipient)
    preserved.recipient = delivery.recipient
  if (currentTtn && currentTtn === delivery.trackingPhoneTtn && delivery.recipientPhone)
    preserved.recipientPhone = delivery.recipientPhone
  return preserved
}

function itemSize(item: Record<string, unknown>) {
  const explicitSize = readableText(item.size) || readableText(item.variation) || readableText(item.option) || readableText(item.characteristics)
  if (explicitSize) return explicitSize
  const title = readableText(item.title)
  const labelled = title.match(/(?:розмір|размер|р\.)\s*([\d]+(?:\s*[-/]\s*[\d]+)?)/i)?.[1]?.replace(/\s/g, '')
  if (labelled) return labelled
  // In the order API the chosen clothing variation is appended to the item title,
  // e.g. "Reis Foreco-TS L (717-720-L)". Catalogue attributes are deliberately
  // not used here because they may describe the parent product rather than the order line.
  return title.match(/(?:^|[\s,])((?:XXS|XS|S|M|L|XL|XXL|XXXL|4XL|5XL|\d{1,3})(?=\s*(?:\(|$)))/i)?.[1] ?? ''
}

function apiNumber(value: unknown) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value !== 'string') return 0
  const normalized = value.replace(/\s/g, '').replace(',', '.').match(/-?\d+(?:\.\d+)?/)?.[0]
  return normalized ? Number(normalized) : 0
}

const epicentrRoyaltyRates: Array<{ category: string; percent: number }> = [
  { category: 'наколінники будівельні', percent: 13 },
  { category: 'рукавиці робочі', percent: 13 },
  { category: 'спецвзуття', percent: 13 },
  { category: 'спецодяг', percent: 13 },
  { category: 'світловідбиваючі жилети', percent: 12 },
  { category: 'гумові чоботи', percent: 15 },
  { category: 'рукавички зимові', percent: 15 },
  { category: 'дощовики і пончо туристичні', percent: 15 },
  { category: 'сабо', percent: 15 },
]

function normalizeCategoryTitle(value: string) {
  return value
    .toLocaleLowerCase('uk-UA')
    .replace(/[’'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function detectedRoyaltyCategory(item: Record<string, unknown>) {
  const product = asRecord(item.product)
  const categorySources = [
    item.category ?? item.categoryName ?? item.category_name ?? item.productCategory ??
      product.category ?? product.categoryName ?? product.category_name ?? product.productCategory,
    ...(Array.isArray(product.categories) ? product.categories : []),
  ]
  const category = categorySources
    .map((source) => {
      const record = asRecord(source)
      const translations = Array.isArray(record.translations) ? record.translations : []
      return translations.map((translation) => readableText(asRecord(translation).title)).join(' ') || readableText(source)
    })
    .join(' ')
  const normalizedCategory = normalizeCategoryTitle(category)
  return epicentrRoyaltyRates.find((rate) => normalizedCategory.includes(rate.category))
}

function categoryRoyaltyPercent(item: Record<string, unknown>) {
  return detectedRoyaltyCategory(item)?.percent
}

type NormalizedItem = { title: string; quantity: number; price: number; raw: Record<string, unknown> }

function epicentrOfferId(item: Record<string, unknown>) {
  return readableText(item.offerId ?? item.offer_id ?? item.productId ?? item.product_id)
}

function epicentrProductKey(item: Record<string, unknown>) {
  const identity = epicentrFamilyIdentity(item)
  return identity.familyKey || identity.legacyKeys[0] || ''
}

function normalizeItems(order: unknown): NormalizedItem[] {
  const source = asRecord(order)
  const nestedOrder = asRecord(source.order)
  const candidates = [source.items, source.products, source.orderItems, nestedOrder.items, nestedOrder.products]
  const rawItems = candidates.find(Array.isArray) as unknown[] | undefined
  return (rawItems ?? []).map((raw) => {
    const item = asRecord(raw)
    const quantity = apiNumber(item.quantity ?? item.qty ?? item.count ?? 1) || 1
    const subtotal = apiNumber(item.subtotal ?? item.total ?? item.amount)
    const directPrice = apiNumber(item.price ?? item.unitPrice ?? item.unit_price)
    return {
      title: readableText(item.title) || readableText(item.name) || readableText(item.productName) || readableText(asRecord(item.product).title),
      quantity,
      price: directPrice || (subtotal ? subtotal / quantity : 0),
      raw: item,
    }
  }).filter((item) => Boolean(item.title))
}

function extractOrder(payload: unknown): Record<string, unknown> {
  const root = asRecord(payload)
  const data = asRecord(root.data)
  const nestedOrder = asRecord(data.order)
  if (Object.keys(nestedOrder).length) return nestedOrder
  if (Object.keys(data).length) return data
  const order = asRecord(root.order)
  return Object.keys(order).length ? order : root
}

async function deliveryReference(url: string, token: string) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  })
  if (!response.ok) return ''
  const payload: unknown = await response.json()
  if (payload && typeof payload === 'object' && 'data' in payload) {
    return readableText((payload as { data: unknown }).data)
  }
  return readableText(payload)
}

function deliveryPointLabel(provider: string | undefined, number: string) {
  if (!number) return ''
  if (provider === 'parcel_box_epicentr') return `Поштомат Епіцентр №${number}`
  if (provider === 'nova_poshta') {
    return number.length === 5 && !number.startsWith('0') ? `Поштомат №${number}` : `Відділення №${number}`
  }
  return `Відділення №${number}`
}

function formatDeliveryPointAddress(provider: string | undefined, officeId: string, address: string) {
  if (!address) return deliveryPointLabel(provider, officeId)
  if (provider === 'parcel_box_epicentr') {
    const officeNumber = /^\d{1,5}$/.test(officeId) ? officeId : ''
    const labelledNumber = address.match(/(?:поштомат(?:\s+Епіцентр)?\s*(?:№\s*)?)(\d{1,5})/i)?.[1]
    const trailingNumber = address.match(/,\s*(\d{1,5})$/)?.[1]
    const number = officeNumber || labelledNumber || trailingNumber || ''
    if (number) {
      const plainAddress = address
        .replace(/поштомат(?:\s+Епіцентр)?\s*(?:№\s*)?\d{1,5}\s*,?\s*/i, '')
        .replace(/,\s*\d{1,5}$/, '')
        .trim()
      return `${deliveryPointLabel(provider, number)}${plainAddress ? `, ${plainAddress}` : ''}`
    }
  }
  if (/(?:відділення|поштомат)[^,]*№/i.test(address)) return address.replace(/№\s+(\d)/g, '№$1')

  // В Новой почте: 1–3 цифры — отделение, 5 цифр — почтомат.
  // Пятизначные коды с ведущим нулём Эпицентр использует и для отделений.
  const trailingNumber = address.match(/(?:,\s*)(\d{1,3}|\d{5})$/)?.[1]
  const leadingNumber = address.match(/^\s*(\d{1,3}|\d{5})\s*,?\s*/)?.[1]
  const officeNumber = /^(?:\d{1,3}|\d{5})$/.test(officeId) ? officeId : ''
  const number = officeNumber || trailingNumber || leadingNumber || ''
  if (!number) return address

  let plainAddress = address
  if (trailingNumber) plainAddress = plainAddress.replace(/(?:,\s*)(?:\d{1,3}|\d{5})$/, '')
  if (leadingNumber) plainAddress = plainAddress.replace(/^\s*(?:\d{1,3}|\d{5})\s*,?\s*/, '')
  const label = deliveryPointLabel(provider, number)
  return `${label}${plainAddress ? `, ${plainAddress}` : ''}`
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const url = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const epicentrToken = Deno.env.get('EPICENTR_API_TOKEN')
  const authorization = request.headers.get('Authorization')
  if (!url || !anonKey || !serviceKey || !epicentrToken || !authorization) {
    return Response.json({ ok: false, message: 'Не хватает настроек функции.' }, { status: 500, headers: corsHeaders })
  }

  const admin = createClient(url, serviceKey)
  let syncAccess
  try {
    syncAccess = await loadMarketplaceSyncAccess(admin, 'Эпицентр')
  } catch {
    return marketplaceSettingsUnavailableResponse(corsHeaders)
  }
  const isScheduledRequest = authorization === `Bearer ${syncAccess.secret}`
  const auth = createClient(url, anonKey, { global: { headers: { Authorization: authorization } } })
  const { data: { user } } = isScheduledRequest ? { data: { user: null } } : await auth.auth.getUser()
  if (!isScheduledRequest && !user) return Response.json({ ok: false, message: 'Нужен вход в CRM.' }, { status: 401, headers: corsHeaders })
  if (!isScheduledRequest && user?.email?.toLowerCase() === 'guest@gmail.com') {
    return Response.json({ ok: false, message: 'Гостевой аккаунт не может запускать синхронизацию.' }, { status: 403, headers: corsHeaders })
  }
  const body = await request.json().catch(() => ({})) as {
    externalId?: unknown
    full?: unknown
    manual?: unknown
    scheduled?: unknown
    acceptExternalIds?: unknown
  }
  const requestedExternalId =
    typeof body.externalId === 'string' ? body.externalId.trim() : ''
  const isTargetedOrderRefresh =
    Boolean(requestedExternalId) &&
    body.full !== true &&
    body.acceptExternalIds === undefined
  if (shouldSkipMarketplaceSync(syncAccess.enabled, isScheduledRequest, isTargetedOrderRefresh))
    return marketplacePausedResponse(corsHeaders)

  if (body.acceptExternalIds !== undefined) {
    if (isScheduledRequest || body.scheduled === true) {
      return Response.json(
        { ok: false, message: 'Принятие недоступно для cron.' },
        { status: 403, headers: corsHeaders },
      )
    }

    let ids: string[]
    try {
      ids = normalizeExternalIds(body.acceptExternalIds, 'epicentr')
    } catch (error) {
      return Response.json(
        {
          ok: false,
          message: error instanceof Error ? error.message : 'Некорректный заказ.',
        },
        { status: 400, headers: corsHeaders },
      )
    }

    const { data: rows, error } = await admin
      .from('crm_orders')
      .select('id,external_id,status,updated_at')
      .eq('platform', 'Эпицентр')
      .in('external_id', ids)
    if (error)
      return Response.json({ ok: false, message: error.message }, { status: 500, headers: corsHeaders })
    if ((rows ?? []).length !== ids.length) {
      return Response.json(
        { ok: false, message: 'Заказ не найден или относится к другой площадке.' },
        { status: 409, headers: corsHeaders },
      )
    }

    const alreadyAccepted: string[] = []
    const changedOrderIds: string[] = []
    const marketplaceStatus = async (externalId: string) => {
      const response = await fetch(
        `https://merchant-api.epicentrm.com.ua/v6/oms/orders/${encodeURIComponent(externalId)}`,
        { headers: { Authorization: `Bearer ${epicentrToken}`, Accept: 'application/json' } },
      )
      if (!response.ok) return { ok: false as const, status: '' }
      return { ok: true as const, status: epicentrOrderStatus(await response.json()) }
    }

    for (const row of rows ?? []) {
      if (isAcceptedMarketplaceStatus(row.status)) {
        alreadyAccepted.push(row.id)
        continue
      }
      if (!isNewMarketplaceStatus(row.status)) {
        return Response.json(
          { ok: false, message: 'Статус заказа уже изменился.' },
          { status: 409, headers: corsHeaders },
        )
      }

      const externalId = String(row.external_id)
      let actual = await marketplaceStatus(externalId)
      if (!actual.ok) {
        return Response.json(
          { ok: false, message: 'Эпицентр не подтвердил текущий статус заказа.' },
          { status: 502, headers: corsHeaders },
        )
      }

      if (!isAcceptedMarketplaceStatus(actual.status)) {
        if (!isNewMarketplaceStatus(actual.status)) {
          return Response.json(
            { ok: false, message: 'Статус заказа на Эпицентре уже изменился.' },
            { status: 409, headers: corsHeaders },
          )
        }

        const allowedResponse = await fetch(
          `https://merchant-api.epicentrm.com.ua/v2/oms/orders/${encodeURIComponent(externalId)}/allowed-statuses`,
          { headers: { Authorization: `Bearer ${epicentrToken}`, Accept: 'application/json' } },
        )
        if (!allowedResponse.ok) {
          return Response.json(
            { ok: false, message: 'Эпицентр не подтвердил доступный переход.' },
            { status: 502, headers: corsHeaders },
          )
        }

        const target = epicentrConfirmationStatus(await allowedResponse.json())
        if (!target) {
          return Response.json(
            { ok: false, message: 'Эпицентр не разрешает принять этот заказ.' },
            { status: 409, headers: corsHeaders },
          )
        }

        const changeResponse = await fetch(
          `https://merchant-api.epicentrm.com.ua/v2/oms/orders/${encodeURIComponent(externalId)}/change-status/to/${encodeURIComponent(target)}`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${epicentrToken}`, Accept: 'application/json' },
          },
        )
        if (!changeResponse.ok) {
          return Response.json(
            { ok: false, message: 'Эпицентр не подтвердил принятие заказа.' },
            { status: 502, headers: corsHeaders },
          )
        }

        actual = await marketplaceStatus(externalId)
        if (!actual.ok || !isAcceptedMarketplaceStatus(actual.status)) {
          return Response.json(
            { ok: false, message: 'Эпицентр не подтвердил фактический статус после принятия.' },
            { status: 502, headers: corsHeaders },
          )
        }
      }

      const normalizedActual = actual.status.trim().toLowerCase()
      const crmStatus = epicentrStatusName(normalizedActual) ?? 'Підтверджено'
      const { data: saved, error: saveError } = await admin
        .from('crm_orders')
        .update({ status: crmStatus })
        .eq('id', row.id)
        .eq('platform', 'Эпицентр')
        .eq('status', row.status)
        .eq('updated_at', row.updated_at)
        .select('id')
        .maybeSingle()
      if (saveError) {
        return Response.json(
          { ok: false, message: saveError.message },
          { status: 500, headers: corsHeaders },
        )
      }
      if (!saved) {
        return Response.json(
          { ok: false, message: 'CRM заказ изменился параллельно; обновите данные.' },
          { status: 409, headers: corsHeaders },
        )
      }
      changedOrderIds.push(saved.id)
    }

    return Response.json(
      {
        ok: true,
        accepted: changedOrderIds.length,
        changedOrderIds,
        alreadyAccepted,
      },
      { headers: corsHeaders },
    )
  }

  const fullSync = body.full === true
  const manual = body.manual && typeof body.manual === 'object' ? body.manual as Record<string, unknown> : {}
  const manualItems = Array.isArray(manual.items) ? manual.items.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')) : []
  let orders: EpicentrOrder[] = []

  if (requestedExternalId) {
    const response = await fetch(`https://merchant-api.epicentrm.com.ua/v6/oms/orders/${requestedExternalId}`, {
      headers: { Authorization: `Bearer ${epicentrToken}`, Accept: 'application/json' },
    })
    if (!response.ok) {
      return Response.json({ ok: false, message: 'Эпицентр не отдал этот заказ.', status: response.status }, { status: 502, headers: corsHeaders })
    }
    const payload: unknown = await response.json()
    const item = extractOrder(payload)
    orders = [{ ...item, id: readableText(item.id) || requestedExternalId, items: (item.items as EpicentrOrder['items']) ?? [] } as EpicentrOrder]
  } else {
    const response = await fetch('https://merchant-api.epicentrm.com.ua/v4/oms/orders', {
      headers: { Authorization: `Bearer ${epicentrToken}`, Accept: 'application/json' },
    })
    if (!response.ok) {
      return Response.json({ ok: false, message: 'Эпицентр не отдал заказы.', status: response.status }, { status: 502, headers: corsHeaders })
    }

    const payload = await response.json() as { items?: EpicentrOrder[] }
    orders = payload.items ?? []
  }
  const listOrders = orders
  const externalIds = listOrders.map((order) => order.id).filter(Boolean)
  let syncContext
  try {
    syncContext = await loadMarketplaceOrderSyncContext(admin, 'Эпицентр', externalIds)
  } catch (error) {
    return Response.json(
      {
        ok: false,
        message: `Не удалось проверить состояние заказов Эпицентра: ${error instanceof Error ? error.message : String(error)}`,
      },
      { status: 500, headers: corsHeaders },
    )
  }
  const { deletedExternalIds, stateByExternalId } = syncContext
  const { orders: importableOrders, deletedSkipped } = excludeDeletedMarketplaceOrders(
    listOrders,
    deletedExternalIds,
    (order) => order.id,
  )
  const hashes = new Map(await Promise.all(importableOrders.map(async (order) => [order.id, await sourceHash(order)] as const)))
  const kyivHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23' }).format(new Date()))
  const ttlMs = (kyivHour >= 7 ? 15 : 60) * 60_000
  const terminalStatusCodes = new Set(['finished', 'completed', 'closed', 'canceled', 'returned', 'canceled_by_seller'])
  const final = (order: EpicentrOrder) => terminalStatusCodes.has(String(order.statusCode).toLowerCase())
  orders = importableOrders.filter((order) => {
    if (requestedExternalId || fullSync) return true
    const state = stateByExternalId.get(order.id)
    return !state || state.source_hash !== hashes.get(order.id) || (!final(order) && Date.now() - Date.parse(state.synced_at) >= ttlMs)
  })
  const skippedUnchanged = importableOrders.length - orders.length
  if (!orders.length) return Response.json({ ok: true, received: listOrders.length, created: 0, updated: 0, skipped: skippedUnchanged, skippedUnchanged, deletedSkipped, changedOrderIds: [] }, { headers: corsHeaders })
  const { data: existingRows, error: existingError } = await admin.from('crm_orders').select('*').in('external_id', orders.map((order) => order.id))
  if (existingError) return Response.json({ ok: false, message: existingError.message }, { status: 500, headers: corsHeaders })
  const existingByExternalId = new Map((existingRows ?? []).map((row) => [row.external_id, row]))
  const { data: batchedItems, error: itemsError } = (existingRows ?? []).length
    ? await admin.from('crm_order_items').select('order_id, position, product_name, size, image_url, quantity, price, cost, cost_usd, royalty_percent, royalty_amount, royalty_manual, marketplace_product_key, cost_manual, price_item_id').in('order_id', existingRows.map((row) => row.id))
    : { data: [] }
  if (itemsError) return Response.json({ ok: false, message: itemsError.message }, { status: 500, headers: corsHeaders })
  const itemsByOrder = new Map<string, Record<string, unknown>[]>()
  for (const item of batchedItems ?? []) itemsByOrder.set(item.order_id, [...(itemsByOrder.get(item.order_id) ?? []), item])
  let priceCostSnapshots: Awaited<ReturnType<typeof loadPlatformPriceCostSnapshots>>
  let productFamilyMappings: Awaited<ReturnType<typeof loadMarketplaceFamilyMappings>>
  let usdRateSchedule: Awaited<ReturnType<typeof loadUsdRateSchedule>>
  try {
    ;[priceCostSnapshots, productFamilyMappings, usdRateSchedule] = await Promise.all([
      loadPlatformPriceCostSnapshots(admin, 'Эпицентр'),
      loadMarketplaceFamilyMappings(admin, 'Эпицентр'),
      loadUsdRateSchedule(admin),
    ])
  } catch (error) {
    return Response.json({ ok: false, message: `Не удалось загрузить привязки себестоимости Эпицентра: ${error instanceof Error ? error.message : String(error)}` }, { status: 500, headers: corsHeaders })
  }
  let created = 0
  let updated = 0
  const skipped = skippedUnchanged
  const changedOrderIds: string[] = []
  const offerRows = orders.flatMap((order) => normalizeItems(order).map((item) => ({
    offer_id: epicentrOfferId(item.raw),
    product_title: item.title,
  }))).filter((item) => item.offer_id)
  if (offerRows.length) {
    await admin.from('crm_epicentr_product_categories').upsert(offerRows, {
      onConflict: 'offer_id',
      ignoreDuplicates: true,
    })
  }
  const offerIds = [...new Set(offerRows.map((item) => item.offer_id))]
  const [{ data: mappedProducts }, { data: royaltyCategories }, { data: mappedRates }] = await Promise.all([
    offerIds.length
      ? admin.from('crm_epicentr_product_categories').select('offer_id, category_id').in('offer_id', offerIds)
      : Promise.resolve({ data: [] }),
    admin.from('crm_epicentr_royalty_categories').select('id, title'),
    admin.from('crm_epicentr_royalty_rates').select('category_id, effective_from, royalty_percent'),
  ])
  const categoryByOffer = new Map((mappedProducts ?? []).map((item) => [item.offer_id, item.category_id]))
  const categoryIdByTitle = new Map(
    (royaltyCategories ?? []).map((category) => [normalizeCategoryTitle(String(category.title)), category.id]),
  )
  const ratesByCategory = new Map<string, Array<{ effective_from: string; royalty_percent: number }>>()
  for (const rate of mappedRates ?? []) {
    if (!rate.category_id) continue
    const existingRates = ratesByCategory.get(rate.category_id) ?? []
    existingRates.push({ effective_from: String(rate.effective_from), royalty_percent: Number(rate.royalty_percent) })
    ratesByCategory.set(rate.category_id, existingRates)
  }
  const mappedRoyaltyPercent = (item: Record<string, unknown>, orderDate: string) => {
    const categoryId = categoryByOffer.get(epicentrOfferId(item))
    if (!categoryId) return undefined
    const orderDay = orderDate.slice(0, 10)
    return (ratesByCategory.get(categoryId) ?? [])
      .filter((rate) => rate.effective_from <= orderDay)
      .sort((first, second) => second.effective_from.localeCompare(first.effective_from))[0]?.royalty_percent
  }
  const ensureDetectedCategory = async (item: Record<string, unknown>) => {
    const offerId = epicentrOfferId(item)
    if (!offerId || categoryByOffer.get(offerId)) return
    const detectedCategory = detectedRoyaltyCategory(item)
    const categoryId = detectedCategory ? categoryIdByTitle.get(detectedCategory.category) : undefined
    if (!categoryId) return
    const { data: updatedMapping } = await admin
      .from('crm_epicentr_product_categories')
      .update({ category_id: categoryId, updated_at: new Date().toISOString() })
      .eq('offer_id', offerId)
      .is('category_id', null)
      .select('category_id')
      .maybeSingle()
    if (updatedMapping?.category_id) {
      categoryByOffer.set(offerId, updatedMapping.category_id)
      return
    }
    const { data: currentMapping } = await admin
      .from('crm_epicentr_product_categories')
      .select('category_id')
      .eq('offer_id', offerId)
      .maybeSingle()
    if (currentMapping?.category_id) categoryByOffer.set(offerId, currentMapping.category_id)
  }
  for (const order of orders) {
    // The targeted endpoint already returns the full order. Keep detail fetches for bulk rows only.
    let source: EpicentrOrder = order
    if (!requestedExternalId) {
      const detailResponse = await fetch(`https://merchant-api.epicentrm.com.ua/v6/oms/orders/${order.id}`, {
        headers: { Authorization: `Bearer ${epicentrToken}`, Accept: 'application/json' },
      })
      if (!detailResponse.ok) return Response.json({ ok: false, message: `Эпицентр не отдал детали заказа ${order.id}.` }, { status: 502, headers: corsHeaders })
      const detailPayload: unknown = await detailResponse.json()
      const detail = extractOrder(detailPayload)
      source = {
        ...order,
        ...detail,
        address: detail.address ?? order.address,
        items: (detail.items ?? order.items) as EpicentrOrder['items'],
      }
    }
    const externalId = source.id
    const existing = { data: existingByExternalId.get(externalId) ?? null }
    // Массовая кнопка добавляет только отсутствующие заказы. Обновление
    // существующего заказа остаётся отдельным действием в его карточке.
    const previousDelivery = (existing.data?.delivery ?? {}) as Record<string, unknown>
    const shipment = source.address?.shipment
    const recipient = source.address?.recipient
    const savedPayment = paymentDetails(previousDelivery, {
      paymentMethod: readableText(shipment?.paymentProvider),
      paymentStatus: readableText(shipment?.paymentStatus),
    })
    let city = readableText(shipment?.settlement) || readableText(shipment?.city) || readableText(source.address?.city)
    let address = readableText(shipment?.address) || readableText(shipment?.office) || readableText(source.address?.address)
    if (shipment?.provider && shipment.settlementId) {
      const provider = encodeURIComponent(shipment.provider)
      const settlementId = encodeURIComponent(shipment.settlementId)
      city ||= await deliveryReference(
        `https://merchant-api.epicentrm.com.ua/v3/deliveries/providers/${provider}/settlements/${settlementId}`,
        epicentrToken,
      )
      if (shipment.officeId) {
        const officeId = encodeURIComponent(shipment.officeId)
        // Адрес в самом заказе нередко приходит без номера отделения.
        // Поэтому справочник отделений имеет приоритет над этим текстом.
        const officeAddress = await deliveryReference(
          `https://merchant-api.epicentrm.com.ua/v3/deliveries/providers/${provider}/settlements/${settlementId}/offices/${officeId}`,
          epicentrToken,
        )
        if (officeAddress) address = officeAddress
      }
    }
    const officeNumber = String(shipment?.officeId ?? '')
    address = formatDeliveryPointAddress(shipment?.provider, officeNumber, address)
    // После отмены Epicentr может вернуть пустой address. Пустой ответ API
    // не должен уничтожать уже полученные контактные данные покупателя.
    const apiCustomer = firstNonEmptyText(fullName(source.address), fullName(recipient))
    const customer = firstNonEmptyText(apiCustomer, existing.data?.customer)
    const apiPhone = firstNonEmptyText(source.address?.phone, recipient?.phone)
    const phone = firstNonEmptyText(apiPhone, existing.data?.phone)
    const customerEmail = firstNonEmptyText(source.address?.email, existing.data?.customer_email)
    const recipientName = firstNonEmptyText(
      fullName(recipient),
      previousDelivery.recipient,
      apiCustomer,
      existing.data?.customer,
    )
    const recipientPhone = firstNonEmptyText(
      recipient?.phone,
      source.address?.phone,
      previousDelivery.recipientPhone,
      existing.data?.phone,
    )
    const statusCode = readableText(source.statusCode ?? (source as unknown as Record<string, unknown>).status)
    const status = (epicentrStatusName(statusCode) ?? statusCode) || 'Не указан'
    const orderNumber = Number(source.number)
    const apiDeliveryStatus = readableText(shipment?.status) || readableText(shipment?.statusCode) || readableText(shipment?.shipmentStatus)
    // Для Эпицентра статус finished означает, что покупатель уже получил
    // отправление. Если отдельный статус перевозчика отсутствует, это более
    // точный источник, чем старое значение «Запланировано» в CRM.
    const deliveryStatus = ['finished', 'completed'].includes(statusCode.toLowerCase())
      ? 'Получено'
      : apiDeliveryStatus ||
        (typeof previousDelivery.status === 'string' && previousDelivery.status !== status ? previousDelivery.status : 'Заплановано')
    const { shipping, shippingSource, deliveryPrice, isFree } = epicentrShipping({
      existingShipping: existing.data?.shipping,
      existingSource: typeof previousDelivery.shippingSource === 'string' ? previousDelivery.shippingSource : undefined,
      deliveryPrice: shipment?.deliveryPrice,
      previousDeliveryPrice: typeof previousDelivery.deliveryPrice === 'number' ? previousDelivery.deliveryPrice : undefined,
      isFree: shipment?.isFree,
      previousIsFree: typeof previousDelivery.isFree === 'boolean' ? previousDelivery.isFree : undefined,
    })
    const deliveryCarrier = readableText(shipment?.provider) || readableText(previousDelivery.carrier) || 'Эпицентр'
    const ttnAfterCancellation = epicentrCancellationTtn(statusCode, readableText(shipment?.number), previousDelivery)
    const deletedTtn = readableText(previousDelivery.trackingDeletedTtn).replace(/\s/g, '')
    const deliveryTtn = deletedTtn && ttnAfterCancellation.ttn.replace(/\s/g, '') === deletedTtn
      ? '' : ttnAfterCancellation.ttn
    const orderUsdRate = usdRateForDate(usdRateSchedule, formatOrderDate(source.createdAt))
    const data = {
      external_id: externalId,
      order_number: Number.isFinite(orderNumber) ? orderNumber : 0,
      order_date: formatOrderDate(source.createdAt),
      order_time: formatOrderTime(source.createdAt),
      customer,
      phone,
      customer_email: customerEmail || null,
      customer_comment: source.comment ?? null,
      platform: 'Эпицентр',
      status,
      shipping,
      // Эквайринг вводится в CRM, а API площадки его не возвращает.
      acquiring: manual.acquiring !== undefined ? Number(manual.acquiring) : Number(existing.data?.acquiring ?? 0),
      acquiring_percent: manual.acquiringPercent !== undefined ? (manual.acquiringPercent === null ? null : Number(manual.acquiringPercent)) : existing.data?.acquiring_percent ?? null,
      delivery: {
        carrier: deliveryCarrier,
        ttn: deliveryTtn,
        epicentrTtn: readableText(shipment?.number),
        recipient: recipientName,
        recipientPhone,
        city,
        address,
        status: deliveryStatus,
        payer: readableText(previousDelivery.payer) || 'Не вказано',
        deliveryPrice,
        isFree,
        isAlternateRecipient: source.address?.isAlternateRecipient ?? false,
        ...savedPayment,
        shippingSource,
        ...preserveTracking(previousDelivery, deliveryCarrier, ttnAfterCancellation.retired ? readableText(previousDelivery.ttn) : deliveryTtn, { city, address }),
        ...(deletedTtn ? {
          trackingDeletedTtn: deletedTtn,
          ...(previousDelivery.ttnHistory ? { ttnHistory: previousDelivery.ttnHistory } : {}),
          ...(previousDelivery.shipmentHistory ? { shipmentHistory: previousDelivery.shipmentHistory } : {}),
        } : {}),
        ...(ttnAfterCancellation.retired ? { ttn: '', ttnHistory: ttnAfterCancellation.ttnHistory } : {}),
        printCheckedAt: typeof previousDelivery.printCheckedAt === 'string' ? previousDelivery.printCheckedAt : undefined,
        printedAt: typeof previousDelivery.printedAt === 'string' ? previousDelivery.printedAt : undefined,
        labelEmailSentAt:
          typeof previousDelivery.labelEmailSentAt === 'string'
            ? previousDelivery.labelEmailSentAt
            : undefined,
        labelEmailSentTtn:
          typeof previousDelivery.labelEmailSentTtn === 'string'
            ? previousDelivery.labelEmailSentTtn
            : undefined,
        labelEmailMessageId:
          typeof previousDelivery.labelEmailMessageId === 'string'
            ? previousDelivery.labelEmailMessageId
            : undefined,
      },
    }

    let orderId = existing.data?.id
    const orderChanged = !existing.data || !same(Object.fromEntries(Object.keys(data).map((key) => [key, existing.data?.[key]])), data)
    if (orderId && orderChanged) {
      const { data: snapshotApplied, error } = await admin.rpc(
        'apply_crm_marketplace_order_snapshot',
        // The RPC uses the current DB row for omitted fields, so a concurrent manual edit wins.
        { p_order_id: orderId, p_data: { ...data, shipping: undefined } },
      )
      if (error || snapshotApplied !== true)
        return Response.json(
          {
            ok: false,
            message:
              error?.message ??
              'Не удалось обновить заказ Эпицентра без изменения финансов платёжного реестра.',
          },
          { status: 500, headers: corsHeaders },
        )
      updated += 1
      changedOrderIds.push(orderId)
    } else if (!orderId) {
      const inserted = await admin.from('crm_orders').insert(data).select('id').single()
      if (inserted.error || !inserted.data?.id) return Response.json({ ok: false, message: inserted.error?.message ?? 'Не удалось создать заказ Эпицентра.' }, { status: 500, headers: corsHeaders })
      orderId = inserted.data?.id
      created += 1
      if (orderId) changedOrderIds.push(orderId)
    }
    if (!orderId) continue

    const currentItems = itemsByOrder.get(orderId) ?? []
    const itemsByPositionAndName = new Map(
      (currentItems ?? []).map((item) => [`${item.position}:${item.product_name}`, item]),
    )
    const itemsByName = new Map(
      (currentItems ?? []).map((item) => [item.product_name, item]),
    )

    // Неполный ответ API не должен очищать уже сохранённые позиции заказа.
    // Заменяем их только если для каждой позиции есть название, цена и количество.
    const validItems = normalizeItems(source).filter((item) =>
      Boolean(item.title.trim()) && Number.isFinite(item.price) && Number.isFinite(item.quantity),
    )
    if (validItems.length) {
      for (const item of validItems) await ensureDetectedCategory(item.raw)
      const familyIdentities = validItems.map((item) => epicentrFamilyIdentity(item.raw))
      const familyConflicts = new Set<string>()
      for (const identity of familyIdentities) {
        if (!identity.familyKey) continue
        const remembered = await rememberMarketplaceFamily(
          admin,
          'Эпицентр',
          identity.familyKey,
          identity.legacyKeys,
          productFamilyMappings,
        )
        if (!remembered) familyConflicts.add(identity.familyKey)
      }
      for (const familyKey of new Set(familyIdentities.map((identity) => identity.familyKey).filter(Boolean))) {
        if (familyConflicts.has(familyKey)) continue
        const representativePosition = familyIdentities.findIndex((identity) => identity.familyKey === familyKey)
        const representative = validItems[representativePosition]
        const promotion = await promoteFamilyPriceLink(
          admin,
          'Эпицентр',
          familyKey,
          mappedLegacyKeys(productFamilyMappings, familyKey),
          priceCostSnapshots,
          representative?.title,
          representative ? itemSize(representative.raw) : '',
        )
        if (promotion.conflict) familyConflicts.add(familyKey)
      }

      const savedItems = await Promise.all(validItems.map(async (item, position) => {
        const snapshotItem = manualItems[position]
        // В ручной синхронизации снимок позиции приоритетнее: API иногда
        // меняет написание товара, но это не повод терять введённые финансы.
        const storedItem = itemsByPositionAndName.get(`${position}:${item.title}`) ?? itemsByName.get(item.title)
        const currentItem = snapshotItem ?? storedItem
        const savedRoyaltyPercent = currentItem?.royalty_percent ?? currentItem?.royaltyPercent
        const royaltyManual = currentItem?.royalty_manual === true || currentItem?.royaltyManual === true || storedItem?.royalty_manual === true
        const automaticRoyaltyPercent = mappedRoyaltyPercent(item.raw, source.createdAt) ?? categoryRoyaltyPercent(item.raw)
        const size = itemSize(item.raw) || readableText(currentItem?.size)
        const previousMarketplaceProductKey = readableText(
          currentItem?.marketplace_product_key ?? currentItem?.marketplaceProductKey,
        )
        const identity = familyIdentities[position]
        const marketplaceProductKey =
          identity?.familyKey && !familyConflicts.has(identity.familyKey)
            ? identity.familyKey
            : identity?.legacyKeys[0] || epicentrProductKey(item.raw) || previousMarketplaceProductKey
        const priceCostMatch = findPlatformPriceCostSnapshot(
          priceCostSnapshots,
          'Эпицентр',
          marketplaceProductKey,
          item.title,
          size,
        )
        const linkedPriceCost = priceCostMatch?.snapshot
        const resolvedCost = resolvedOrderItemCost(currentItem, linkedPriceCost, orderUsdRate)
        return {
          order_id: orderId,
          position,
          product_name: item.title,
          size,
          image_url: readableText(item.raw.image) || readableText(item.raw.imageUrl) || readableText(asRecord(item.raw.product).image),
          quantity: item.quantity,
          price: item.price,
          cost: resolvedCost.cost,
          cost_usd: resolvedCost.costUsd,
          marketplace_product_key: marketplaceProductKey || null,
          cost_manual: resolvedCost.costManual,
          price_item_id: resolvedCost.priceItemId,
          royalty_percent: royaltyManual ? savedRoyaltyPercent ?? null : automaticRoyaltyPercent ?? null,
          royalty_amount: currentItem?.royalty_amount ?? currentItem?.royaltyAmount ?? null,
          royalty_manual: royaltyManual,
        }
      }))
      const comparableSaved = savedItems.map(({ order_id: _orderId, ...item }) => item)
      const comparableExisting = currentItems.map(({ order_id: _orderId, ...item }) => item).sort((left, right) => Number(left.position) - Number(right.position))
      if (!same(comparableSaved, comparableExisting)) {
        const { error: replaceError } = await admin.rpc('replace_crm_order_items', { p_order_id: orderId, p_items: savedItems })
        if (replaceError) return Response.json({ ok: false, message: `Не удалось сохранить позиции: ${replaceError.message}` }, { status: 500, headers: corsHeaders })
        if (!orderChanged) { updated += 1; changedOrderIds.push(orderId) }
      }
    }
    const { error: stateError } = await admin.from('crm_marketplace_order_sync_state').upsert({
      platform: 'Эпицентр',
      external_id: externalId,
      order_id: orderId,
      source_hash: hashes.get(order.id),
      synced_at: new Date().toISOString(),
    })
    if (stateError)
      return Response.json({ ok: false, message: stateError.message }, { status: 500, headers: corsHeaders })
  }

  return Response.json({ ok: true, received: listOrders.length, created, updated, skipped, skippedUnchanged: skipped, deletedSkipped, changedOrderIds: [...new Set(changedOrderIds)] }, { headers: corsHeaders })
})
