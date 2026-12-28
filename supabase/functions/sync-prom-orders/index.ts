import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { loadUsdRateSchedule, usdRateForDate } from '../_shared/currency-rate.ts'
import {
  findPlatformPriceCostSnapshot,
  loadPlatformPriceCostSnapshots,
  resolvedOrderItemCost,
} from '../_shared/price-cost.ts'
import {
  loadMarketplaceFamilyMappings,
  mappedFamilyKey,
  mappedLegacyKeys,
  promLegacyProductKeys,
  promVariationFamilyKey,
  promoteFamilyPriceLink,
  rememberMarketplaceFamily,
  type MarketplaceFamilyIdentity,
} from '../_shared/marketplace-family.ts'
import {
  marketplaceDeletedCarrierReplacement,
  marketplaceMatchesCarrierDelivery,
  marketplaceMustKeepCarrierDelivery,
  marketplaceReplacementHistory,
} from '../_shared/delivery-history.ts'
import { paymentDetails } from '../_shared/payment-details.ts'
import { recoverConcurrentPromInsert } from '../_shared/prom-order-insert-race.ts'
import { loadMarketplaceOrderSyncContext } from '../_shared/marketplace-order-sync-context.ts'
import {
  loadMarketplaceSyncAccess,
  marketplacePausedResponse,
  marketplaceSettingsUnavailableResponse,
  shouldSkipMarketplaceSync,
} from '../_shared/marketplace-sync-settings.ts'
import {
  resolvePromShipping,
  shouldWaivePromPromoShippingForUnclaimedReturn,
} from '../_shared/prom-delivery.ts'
import { excludeDeletedMarketplaceOrders } from '../_shared/deleted-marketplace-orders.ts'
import { shouldLoadMarketplaceFeed } from '../_shared/targeted-feed-fast-path.ts'
import {
  acceptPromOrders,
  normalizePromExternalIds,
  promConfirmedAcceptance,
} from '../_shared/prom-order-action.ts'
import {
  hasPromInstallmentPayment,
  isPromWebsiteOrder,
  promInstallmentCommissionAmount,
  promOrderLevelCommission,
  protectLegacyPromFinancialSnapshot,
  shouldProtectLegacyPromFinancials,
  shouldUseSeparatedPromInstallmentAccounting,
} from '../_shared/prom-order-financials.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

type RecordValue = Record<string, unknown>

const asRecord = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {}
const text = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : ''
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`
  return JSON.stringify(value)
}
async function sourceHash(value: unknown) {
  const bytes = new TextEncoder().encode(stableStringify(value))
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}
const same = (left: unknown, right: unknown) => stableStringify(left) === stableStringify(right)
const number = (value: unknown) =>
  Number(
    text(value)
      .replace(/\s/g, '')
      .replace(',', '.')
      .replace(/[^\d.-]/g, ''),
  ) || 0
const pick = (record: RecordValue, ...keys: string[]) =>
  keys
    .map((key) => record[key])
    .find((value) => value !== undefined && value !== null && value !== '')
function promProductKey(item: RecordValue) {
  // Legacy fallback only. Canonical cost identity is variation_group:<id>.
  const sku = text(item.sku).trim()
  if (sku) return `sku:${sku}`
  const externalId = text(item.external_id).trim()
  if (externalId) return `external:${externalId}`
  const productId = text(pick(item, 'product_id', 'productId')).trim()
  if (productId) return `product:${productId}`
  return ''
}

type PromProductCache = Map<string, Promise<RecordValue | null>>

async function promProductById(
  productId: string,
  promToken: string,
  cache: PromProductCache,
): Promise<RecordValue | null> {
  if (!productId) return null
  const cached = cache.get(productId)
  if (cached) return cached

  const pending = (async () => {
    try {
      const response = await fetch(
        `https://my.prom.ua/api/v1/products/${encodeURIComponent(productId)}`,
        {
          headers: { Authorization: `Bearer ${promToken}`, Accept: 'application/json' },
        },
      )
      if (!response.ok) return null
      const payload = asRecord(await response.json())
      const product = asRecord(payload.product ?? payload.data ?? payload)
      return Object.keys(product).length ? product : null
    } catch {
      return null
    }
  })()

  cache.set(productId, pending)
  return pending
}

async function resolvedPromFamilyIdentity(
  item: RecordValue,
  promToken: string,
  mappings: Map<string, string>,
  productCache: PromProductCache,
): Promise<MarketplaceFamilyIdentity> {
  const orderLegacyKeys = promLegacyProductKeys(item)
  // A historical order can retain a SKU that has since been changed in Prom.
  const productKeys = orderLegacyKeys.filter((key) => key.startsWith('product:'))
  const knownFamily = mappedFamilyKey(mappings, productKeys)
  if (knownFamily) return { familyKey: knownFamily, legacyKeys: productKeys }

  const productId = text(pick(item, 'rzid', 'variation_id', 'id', 'product_id', 'productId')).trim()
  if (!productId) return { familyKey: mappedFamilyKey(mappings, orderLegacyKeys), legacyKeys: orderLegacyKeys }

  const product = await promProductById(productId, promToken, productCache)
  if (!product) return { familyKey: '', legacyKeys: productKeys }

  const legacyKeys = promLegacyProductKeys(item, product).filter(
    (key) => !key.startsWith('sku:') || Boolean(text(product.sku).trim()),
  )
  return {
    familyKey: promVariationFamilyKey(product) || mappedFamilyKey(mappings, legacyKeys),
    legacyKeys,
  }
}
function preserveTracking(
  delivery: RecordValue,
  carrier: string,
  ttn: string,
  destination: { city: string; address: string },
): RecordValue {
  const deletedCarrierReplacement = marketplaceDeletedCarrierReplacement(delivery, carrier, ttn)
  if (deletedCarrierReplacement) return deletedCarrierReplacement
  if (!marketplaceMatchesCarrierDelivery(delivery, carrier, ttn))
    return marketplaceReplacementHistory(delivery, carrier, ttn, destination)
  const keepCarrierDelivery = marketplaceMustKeepCarrierDelivery(delivery, carrier, ttn)
  const preserved = Object.fromEntries(
    Object.entries(delivery).filter(
      ([key, value]) =>
        (key.startsWith('tracking') &&
          !['trackingLastCheckedAt', 'trackingLastError'].includes(key) &&
          value !== undefined) ||
        (['shipmentHistory', 'ttnHistory', 'addressHistory'].includes(key) && value !== undefined),
    ),
  )
  if (keepCarrierDelivery) {
    preserved.ttn = delivery.ttn
    preserved.city = delivery.city
    preserved.address = delivery.address
  } else {
    if (text(delivery.trackingDestinationCity)) preserved.city = delivery.city
    if (text(delivery.trackingDestinationAddress)) preserved.address = delivery.address
  }
  const currentTtn = String(delivery.ttn ?? '').replace(/\s/g, '')
  if (currentTtn && currentTtn === delivery.trackingRecipientTtn && delivery.recipient)
    preserved.recipient = delivery.recipient
  if (currentTtn && currentTtn === delivery.trackingPhoneTtn && delivery.recipientPhone)
    preserved.recipientPhone = delivery.recipientPhone
  return preserved
}
const promStatusNames: Record<string, string> = {
  pending: 'Новий',
  received: 'Принято',
  delivered: 'Виконано',
  canceled: 'Скасовано',
  cancelled: 'Скасовано',
}
const firstNumber = (...values: unknown[]) => {
  for (const value of values) {
    const parsed = number(value)
    if (parsed !== 0) return parsed
  }
  return 0
}
function readable(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  const record = asRecord(value)
  return text(pick(record, 'title', 'name', 'label', 'value', 'description'))
}

function displayDeliveryStatus(status: string) {
  const names: Record<string, string> = {
    initial: 'Заплановано',
  }
  return names[status.toLowerCase()] ?? status
}

function deliveryPayer(value: unknown): string {
  const payer = readable(value)
  const normalized = payer.toLowerCase()
  if (/(?:отримувач|получател|recipient|buyer|customer)/i.test(normalized)) return 'Получатель'
  if (/(?:відправник|отправител|sender|seller|merchant)/i.test(normalized)) return 'Отправитель'
  const names: Record<string, string> = {
    recipient: 'Получатель',
    buyer: 'Получатель',
    customer: 'Получатель',
    sender: 'Отправитель',
    seller: 'Отправитель',
    merchant: 'Отправитель',
  }
  return names[normalized] ?? payer
}

// Prom не во всех ответах присылает отдельное поле payer. В таком случае
// его тариф доставки «... (платна)» означает оплату получателем.
function payerFromDeliveryOption(value: unknown): string {
  const option = readable(value).toLowerCase()
  if (/(?:безкоштов|бесплат|free)/i.test(option)) return 'Отправитель'
  if (/(?:платн|paid)/i.test(option)) return 'Получатель'
  return ''
}

function findDeliveryTracking(value: unknown, depth = 0): string {
  if (depth > 5) return ''
  const record = asRecord(value)
  for (const [key, candidate] of Object.entries(record)) {
    if (/(?:ttn|tracking|declaration|waybill)/i.test(key)) {
      const found = text(candidate) || readable(candidate)
      if (found) return found
    }
    if (candidate && typeof candidate === 'object') {
      const found = findDeliveryTracking(candidate, depth + 1)
      if (found) return found
    }
  }
  return ''
}

function promShipment(order: RecordValue, previous: RecordValue) {
  const rawDelivery = asRecord(pick(order, 'delivery', 'delivery_data'))
    const incoming =
      text(
        pick(
          order,
          'delivery_declaration_number',
          'delivery_declaration_id',
          'declaration_number',
          'tracking_number',
        ),
      ) ||
      text(pick(rawDelivery, 'declaration_number', 'declaration_id', 'tracking_number', 'ttn')) ||
      findDeliveryTracking(order)
  const active = text(previous.ttn).trim()
  const deleted = text(previous.trackingDeletedTtn)
  const stale = !!deleted && deleted.replace(/\s/g, '') === incoming.replace(/\s/g, '')
  const checkNova = !incoming.trim() && !!active && /nova|нова|новая/i.test(text(previous.carrier))
  return { trackingNumber: stale ? active : incoming.trim() || active, checkNova }
}

function historyValues(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : []
}

function historyKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

function uniqueHistory(values: string[]): string[] {
  const seen = new Set<string>()
  return values.filter((value) => {
    const normalized = historyKey(value)
    if (!normalized || seen.has(normalized)) return false
    seen.add(normalized)
    return true
  })
}

function fullDeliveryAddress(city: string, address: string): string {
  return [city, address].filter(Boolean).join(', ')
}

function promRecipientAddress(value: unknown): string {
  const address = asRecord(value)
  const street = readable(pick(address, 'address', 'full_address', 'street_name', 'street'))
  const building = text(pick(address, 'building_number', 'house_number', 'building'))
  const apartment = text(pick(address, 'apartment_number', 'apartment', 'flat'))
  return [street, building && `буд. ${building}`, apartment && `кв. ${apartment}`]
    .filter(Boolean)
    .join(', ')
}

function findDeliveryPayer(value: unknown, depth = 0): string {
  if (depth > 5) return ''
  const record = asRecord(value)
  for (const [key, candidate] of Object.entries(record)) {
    if (/(?:sender_pays|seller_pays|merchant_pays)/i.test(key) && candidate === true)
      return 'Отправитель'
    if (/(?:recipient_pays|buyer_pays|customer_pays)/i.test(key) && candidate === true)
      return 'Получатель'
    if (/(?:payer|payor|sender_pays|recipient_pays)/i.test(key)) {
      const found = deliveryPayer(candidate)
      if (found) return found
    }
    if (candidate && typeof candidate === 'object') {
      const found = findDeliveryPayer(candidate, depth + 1)
      if (found) return found
    }
  }
  return ''
}
function commissionAmount(value: unknown): number | undefined {
  const record = asRecord(value)
  for (const [key, candidate] of Object.entries(record)) {
    if (/(?:commission|prosale|royalty|catalog)/i.test(key)) {
      const amount = number(candidate)
      if (amount !== 0) return amount
      const nestedAmount = number(pick(asRecord(candidate), 'amount', 'price', 'value'))
      if (nestedAmount !== 0) return nestedAmount
    }
    if (candidate && typeof candidate === 'object') {
      const amount = commissionAmount(candidate)
      if (amount !== undefined) return amount
    }
  }
  return undefined
}

function dateParts(value: unknown) {
  const source = text(value)
  // Prom sometimes returns a UTC timestamp such as `2026-08-11T18:56:00+00:00`.
  // Preserve a plain local timestamp, but convert every timestamp carrying a
  // timezone suffix to Kyiv before saving it in the CRM.
  const match = source.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/)
  if (match) return { date: `${match[3]}.${match[2]}.${match[1]}`, time: `${match[4]}:${match[5]}` }
  const parsed = new Date(source)
  if (!Number.isNaN(parsed.getTime())) {
    const parts = new Intl.DateTimeFormat('uk-UA', {
      timeZone: 'Europe/Kyiv',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(parsed)
    const get = (kind: string) => parts.find((part) => part.type === kind)?.value ?? ''
    return {
      date: `${get('day')}.${get('month')}.${get('year')}`,
      time: `${get('hour')}:${get('minute')}`,
    }
  }
  return { date: '', time: '' }
}

function customerName(order: RecordValue) {
  return (
    [text(order.client_last_name), text(order.client_first_name), text(order.client_second_name)]
      .filter(Boolean)
      .join(' ') ||
    text(order.name) ||
    'Покупатель Prom'
  )
}

function promClientName(client: RecordValue) {
  return (
    [
      text(pick(client, 'client_last_name', 'last_name', 'lastName', 'surname')),
      text(pick(client, 'client_first_name', 'first_name', 'firstName', 'name_first')),
      text(
        pick(
          client,
          'client_second_name',
          'middle_name',
          'middleName',
          'second_name',
          'patronymic',
        ),
      ),
    ]
      .filter(Boolean)
      .join(' ') || readable(pick(client, 'full_name', 'fullName', 'name'))
  )
}

function phoneKey(value: unknown) {
  const digits = text(value).replace(/\D/g, '')
  if (digits.length === 12 && digits.startsWith('380')) return `0${digits.slice(3)}`
  if (digits.length === 9) return `0${digits}`
  return digits.length >= 10 ? digits : ''
}

function samePhone(left: unknown, right: unknown) {
  const leftKey = phoneKey(left)
  const rightKey = phoneKey(right)
  return Boolean(leftKey && rightKey && leftKey === rightKey)
}

function personNameKey(value: unknown) {
  return text(value).trim().replace(/\s+/g, ' ').toLocaleLowerCase('uk-UA')
}

function promClientPhone(client: RecordValue) {
  return text(
    pick(client, 'phone', 'client_phone', 'phone_number', 'phoneNumber', 'mobile', 'mobile_phone'),
  )
}

function promClientEmail(client: RecordValue) {
  return text(pick(client, 'email', 'client_email', 'email_address', 'emailAddress'))
}

async function promClientById(
  clientId: string,
  promToken: string,
  cache: Map<string, Promise<RecordValue | null>>,
): Promise<RecordValue | null> {
  if (!clientId) return null
  const cached = cache.get(clientId)
  if (cached) return cached

  const pending = (async () => {
    try {
      const response = await fetch(
        `https://my.prom.ua/api/v1/clients/${encodeURIComponent(clientId)}`,
        {
          headers: { Authorization: `Bearer ${promToken}`, Accept: 'application/json' },
        },
      )
      if (!response.ok) return null
      const payload = asRecord(await response.json())
      const client = asRecord(payload.client ?? payload.data ?? payload)
      return Object.keys(client).length ? client : null
    } catch {
      return null
    }
  })()

  cache.set(clientId, pending)
  return pending
}

function recipientName(value: unknown): string {
  const record = asRecord(value)
  const fullName = [
    text(pick(record, 'last_name', 'lastName', 'surname')),
    text(pick(record, 'first_name', 'firstName', 'name_first')),
    text(pick(record, 'middle_name', 'middleName', 'second_name', 'patronymic')),
  ]
    .filter(Boolean)
    .join(' ')
  return (
    fullName ||
    readable(pick(record, 'full_name', 'fullName', 'name', 'title', 'value')) ||
    text(value)
  )
}

function recipientPhone(value: unknown): string {
  const record = asRecord(value)
  return text(pick(record, 'phone', 'phone_number', 'phoneNumber', 'mobile', 'mobile_phone'))
}

function deliveryRecipientName(...sources: RecordValue[]): string {
  for (const source of sources) {
    const direct = readable(
      pick(
        source,
        'delivery_recipient_name',
        'recipient_name',
        'recipientName',
        'receiver_name',
        'receiverName',
      ),
    )
    if (direct) return direct
    const nested = recipientName(
      pick(
        source,
        'delivery_recipient',
        'recipient',
        'receiver',
        'recipient_data',
        'recipientData',
        'receiver_data',
        'receiverData',
      ),
    )
    if (nested) return nested
  }
  return ''
}

function deliveryRecipientPhone(...sources: RecordValue[]): string {
  for (const source of sources) {
    const direct = text(
      pick(
        source,
        'delivery_recipient_phone',
        'recipient_phone',
        'recipientPhone',
        'receiver_phone',
        'receiverPhone',
      ),
    )
    if (direct) return direct
    const nested = recipientPhone(
      pick(
        source,
        'delivery_recipient',
        'recipient',
        'receiver',
        'recipient_data',
        'recipientData',
        'receiver_data',
        'receiverData',
      ),
    )
    if (nested) return nested
  }
  return ''
}

function resolvePromPhones(
  order: RecordValue,
  client: RecordValue,
  existingOrder: RecordValue,
  buyerName: string,
  previousDelivery: RecordValue,
  rawDelivery: RecordValue,
  deliveryProvider: RecordValue,
) {
  const rawRecipientAddress = asRecord(rawDelivery.recipient_address)
  const providerRecipientAddress = asRecord(deliveryProvider.recipient_address)
  const currentRecipientName = deliveryRecipientName(
    order,
    rawDelivery,
    deliveryProvider,
    rawRecipientAddress,
    providerRecipientAddress,
  )
  const previousRecipientName = text(previousDelivery.recipient)
  const recipientName = currentRecipientName || previousRecipientName
  const canPreserveRecipientPhone =
    !currentRecipientName ||
    !previousRecipientName ||
    personNameKey(currentRecipientName) === personNameKey(previousRecipientName)
  const addressRecipientPhone =
    recipientPhone(rawRecipientAddress) || recipientPhone(providerRecipientAddress)
  const resolvedRecipientPhone =
    deliveryRecipientPhone(
      order,
      rawDelivery,
      deliveryProvider,
      rawRecipientAddress,
      providerRecipientAddress,
    ) ||
    addressRecipientPhone ||
    (canPreserveRecipientPhone ? text(previousDelivery.recipientPhone) : '')
  const differentPeople =
    Boolean(personNameKey(buyerName) && personNameKey(recipientName)) &&
    personNameKey(buyerName) !== personNameKey(recipientName)
  const buyerCandidate = (value: unknown) =>
    differentPeople && samePhone(value, resolvedRecipientPhone) ? '' : text(value)
  const buyerPhone =
    // These fields explicitly belong to the buyer, even when two people share a number.
    promClientPhone(asRecord(order.client)) ||
    buyerCandidate(promClientPhone(client)) ||
    text(order.client_phone) ||
    // Historical and ambiguous fields can contain the recipient's phone.
    buyerCandidate(existingOrder.phone) ||
    (resolvedRecipientPhone ? buyerCandidate(order.phone) : '')
  return { buyerPhone, recipientName, recipientPhone: resolvedRecipientPhone }
}

function sourceItems(order: RecordValue) {
  const items = order.products ?? order.items
  return Array.isArray(items) ? items.map(asRecord) : []
}

function findNestedSize(value: unknown, depth = 0): string {
  if (depth > 5) return ''
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findNestedSize(child, depth + 1)
      if (found) return found
    }
    return ''
  }
  const record = asRecord(value)
  const ownLabel = readable(pick(record, 'name', 'title', 'label')).toLowerCase()
  if (/(?:size|розмір|размер)/i.test(ownLabel)) {
    const ownValue = readable(pick(record, 'value', 'values', 'text', 'description'))
    if (ownValue) return ownValue
  }
  for (const [key, candidate] of Object.entries(record)) {
    if (/(?:^size$|size|розмір|размер)/i.test(key)) {
      const found = readable(candidate) || findNestedSize(candidate, depth + 1)
      if (found) return found
    }
    if (candidate && typeof candidate === 'object') {
      const found = findNestedSize(candidate, depth + 1)
      if (found) return found
    }
  }
  return ''
}

type ProductTranslationResult = { name: string; retry: boolean }

function promTranslationProductId(item: RecordValue) {
  const productId = text(pick(item, 'product_id', 'productId')).trim()
  if (productId) return productId
  return text(pick(item, 'rzid', 'variation_id', 'id')).trim()
}

async function ukrainianProductNameById(
  productId: string,
  promToken: string,
  cache: Map<string, Promise<ProductTranslationResult>>,
) {
  const cached = cache.get(productId)
  if (cached) return cached

  const pending = (async (): Promise<ProductTranslationResult> => {
    try {
      const endpoint = new URL(
        `https://my.prom.ua/api/v1/products/translation/${encodeURIComponent(productId)}`,
      )
      endpoint.searchParams.set('lang', 'uk')
      const response = await fetch(endpoint, {
        headers: { Authorization: `Bearer ${promToken}`, Accept: 'application/json' },
      })
      if (!response.ok) {
        const retry = response.status === 408 || response.status === 429 || response.status >= 500
        return { name: '', retry }
      }
      const payload = asRecord(await response.json())
      const translation = asRecord(payload.translation)
      const data = asRecord(payload.data)
      const name = (
        readable(pick(payload, 'name', 'title', 'product_name')) ||
        readable(pick(translation, 'name', 'title', 'product_name')) ||
        readable(pick(data, 'name', 'title', 'product_name'))
      ).trim()
      return { name, retry: false }
    } catch {
      return { name: '', retry: true }
    }
  })()

  cache.set(productId, pending)
  return pending
}

async function resolvedUkrainianProductName(
  item: RecordValue,
  fallbackName: string,
  promToken: string,
  cache: Map<string, Promise<ProductTranslationResult>>,
): Promise<ProductTranslationResult> {
  const direct = readable(
    pick(item, 'name_ua', 'name_uk', 'product_name_ua', 'product_name_uk'),
  ).trim()
  if (direct) return { name: direct, retry: false }

  const productId = promTranslationProductId(item)
  if (!productId) return { name: fallbackName, retry: false }
  const translated = await ukrainianProductNameById(productId, promToken, cache)
  return { name: translated.name || fallbackName, retry: translated.retry }
}

function productSize(item: RecordValue, name: string) {
  const direct = readable(
    pick(item, 'variation', 'size', 'option', 'options', 'variant', 'variation_name', 'size_name'),
  )
  if (direct) return direct
  const nested = findNestedSize(
    [
      item.product,
      item.product_data,
      item.product_variant,
      item.variants,
      item.options,
      item.attributes,
      item.characteristics,
      item.parameters,
      item.properties,
    ],
  )
  if (nested) return nested
  // For text modifications Prom appends the selected value to the order item
  // name: "... трикотажні 09" or "... черевики (42)". SKU stays an article
  // and is deliberately never used to determine a size.
  const trailingSize = name.match(
    /(?:\s|\()((?:\d{1,2}(?:[.,]\d+)?)|xxxl|xxl|xl|xs|s|m|l)\)?\s*$/i,
  )?.[1]
  return trailingSize?.replace(',', '.') ?? ''
  /* Legacy fallback retained only for source-history context; do not execute it.
  // In Prom order lines the selected size is often the final separate value in
  // the product name, for example "... трикотажні 09" or "... Польща 42".
  // Do not infer it from SKU: SKU is an article, not a size.
  const legacyTrailingSize = name.match(/(?:^|\s)(\d{1,2})\s*$/)?.[1]
  if (legacyTrailingSize) return legacyTrailingSize
  return name.match(/(?:розмір|размер|size|р\.)\s*([\d]+(?:\s*[-/]\s*[\d]+)?|xs|s|m|l|xl|xxl|xxxl)/i)?.[1]?.replace(/\s/g, '') ?? ''
  */
}

type FeedProductInfo = { size: string; imageUrl: string }
type PromFeedProducts = {
  byOfferId: Map<string, FeedProductInfo>
  byUniqueAlias: Map<string, FeedProductInfo>
}

function promFeedIdentifiers(item: RecordValue) {
  return [
    ...new Set(
      [
        text(pick(item, 'rzid', 'variation_id', 'id')).trim(),
        text(pick(item, 'product_id', 'productId')).trim(),
        text(item.external_id).trim(),
        text(item.sku).trim(),
      ].filter(Boolean),
    ),
  ]
}

function productFromPromFeed(item: RecordValue, feedProducts: PromFeedProducts) {
  const identifiers = promFeedIdentifiers(item)
  for (const identifier of identifiers) {
    const exact = feedProducts.byOfferId.get(identifier)
    if (exact) return exact
  }
  for (const identifier of identifiers) {
    const alias = feedProducts.byUniqueAlias.get(identifier)
    if (alias) return alias
  }
  return undefined
}

async function resolvedProductSize(
  item: RecordValue,
  name: string,
  promToken: string,
  feedProducts: PromFeedProducts,
  productCache: PromProductCache,
  useProductFallback: boolean,
) {
  const fromOrder = productSize(item, name)
  if (fromOrder) return fromOrder

  const fromFeed = productFromPromFeed(item, feedProducts)?.size
  if (fromFeed) return fromFeed

  const productIds = [...new Set(
    [item.rzid, item.variation_id, item.product_id, item.productId, item.id]
      .map((value) => text(value).trim())
      .filter(Boolean),
  )]
  for (const productId of productIds) {
    const cached = productCache.get(productId)
    if (!cached && !useProductFallback) continue
    const product = cached ? await cached : await promProductById(productId, promToken, productCache)
    const size = product ? productSize(product, text(product.name) || name) : ''
    if (size) return size
  }
  return ''
}

function isSizeParameter(name: string) {
  const normalized = name.trim().toLocaleLowerCase()
  if (/(?:упаков|пакув|короб|pack|box)/i.test(normalized)) return false
  return /(?:^|[^\p{L}])(?:розмір|размер|size)(?=$|[^\p{L}])/iu.test(normalized)
}

function decodeXmlText(value: string) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim()
}

function productFromFeedBody(body: string): FeedProductInfo {
  const imageUrl = decodeXmlText(body.match(/<picture\b[^>]*>([\s\S]*?)<\/picture>/i)?.[1] ?? '')
  for (const param of body.matchAll(
    /<param\b[^>]*\bname=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/param>/gi,
  )) {
    if (isSizeParameter(decodeXmlText(param[2]))) return { size: decodeXmlText(param[3]), imageUrl }
  }
  return { size: '', imageUrl }
}

async function productsFromPromFeed(feedUrl: string | undefined): Promise<PromFeedProducts> {
  const byOfferId = new Map<string, FeedProductInfo>()
  const byUniqueAlias = new Map<string, FeedProductInfo>()
  if (!feedUrl) return { byOfferId, byUniqueAlias }
  const aliasOwner = new Map<string, string>()
  const ambiguousAliases = new Set<string>()
  try {
    const response = await fetch(feedUrl)
    if (!response.ok) return { byOfferId, byUniqueAlias }
    const xml = await response.text()
    for (const match of xml.matchAll(
      /<offer\b[^>]*\bid=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/offer>/gi,
    )) {
      const offerId = match[2].trim()
      const body = match[3]
      const product = productFromFeedBody(body)
      if (!product.size && !product.imageUrl) continue
      byOfferId.set(offerId, product)

      const vendorCode = decodeXmlText(
        body.match(/<vendorCode\b[^>]*>([\s\S]*?)<\/vendorCode>/i)?.[1] ?? '',
      )
      if (!vendorCode || ambiguousAliases.has(vendorCode)) continue
      const owner = aliasOwner.get(vendorCode)
      if (owner && owner !== offerId) {
        byUniqueAlias.delete(vendorCode)
        ambiguousAliases.add(vendorCode)
        continue
      }
      aliasOwner.set(vendorCode, offerId)
      byUniqueAlias.set(vendorCode, product)
    }
  } catch {
    // The marketplace sync continues with order data if the catalogue feed is unavailable.
  }
  return { byOfferId, byUniqueAlias }
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const url = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const promToken = Deno.env.get('PROM_API_TOKEN')
  const authorization = request.headers.get('Authorization')
  if (!url || !anonKey || !serviceKey || !promToken || !authorization) {
    return Response.json(
      { ok: false, message: 'Не хватает настроек Prom.' },
      { status: 500, headers: corsHeaders },
    )
  }

  const admin = createClient(url, serviceKey)
  let syncAccess
  try {
    syncAccess = await loadMarketplaceSyncAccess(admin, 'Пром')
  } catch {
    return marketplaceSettingsUnavailableResponse(corsHeaders)
  }
  const isScheduledRequest = authorization === `Bearer ${syncAccess.secret}`
  const auth = createClient(url, anonKey, { global: { headers: { Authorization: authorization } } })
  const {
    data: { user },
  } = isScheduledRequest ? { data: { user: null } } : await auth.auth.getUser()
  if (!isScheduledRequest && !user)
    return Response.json(
      { ok: false, message: 'Нужен вход в CRM.' },
      { status: 401, headers: corsHeaders },
    )
  if (!isScheduledRequest && user?.email?.toLowerCase() === 'guest@gmail.com')
    return Response.json(
      { ok: false, message: 'Гостевой аккаунт не может запускать синхронизацию.' },
      { status: 403, headers: corsHeaders },
    )

  const body = (await request.json().catch(() => ({}))) as {
    externalId?: unknown
    full?: unknown
    manual?: unknown
    completeExternalIds?: unknown
    dismissCompletionExternalIds?: unknown
    acceptExternalIds?: unknown
  }
  const requestedExternalId =
    typeof body.externalId === 'string' ? body.externalId.replace(/^prom:/, '').trim() : ''
  const isTargetedOrderRefresh =
    Boolean(requestedExternalId) &&
    body.full !== true &&
    body.acceptExternalIds === undefined &&
    body.completeExternalIds === undefined &&
    body.dismissCompletionExternalIds === undefined
  if (shouldSkipMarketplaceSync(syncAccess.enabled, isScheduledRequest, isTargetedOrderRefresh))
    return marketplacePausedResponse(corsHeaders)

  if (body.acceptExternalIds !== undefined) {
    if (isScheduledRequest || (body as RecordValue).scheduled === true) {
      return Response.json(
        { ok: false, message: 'Принятие заказов доступно только пользователю CRM.' },
        { status: 403, headers: corsHeaders },
      )
    }
    let ids: string[]
    try {
      ids = normalizePromExternalIds(body.acceptExternalIds)
    } catch {
      return Response.json(
        { ok: false, message: 'Неверный список ID заказов Prom для принятия.' },
        { status: 400, headers: corsHeaders },
      )
    }
    if (
      body.completeExternalIds !== undefined ||
      body.dismissCompletionExternalIds !== undefined ||
      body.manual !== undefined ||
      body.externalId !== undefined
    ) {
      return Response.json(
        { ok: false, message: 'Нельзя совмещать принятие с другими действиями Prom.' },
        { status: 400, headers: corsHeaders },
      )
    }
    if (!ids.length)
      return Response.json(
        { ok: true, accepted: 0, changedOrderIds: [], alreadyAccepted: [] },
        { headers: corsHeaders },
      )
    try {
      const result = await acceptPromOrders(ids, {
        load: async (externalIds) => {
          const { data, error } = await admin
            .from('crm_orders')
            .select('id, external_id, status, updated_at')
            .eq('platform', 'Пром')
            .in('external_id', externalIds)
          if (error) throw error
          return data ?? []
        },
        setReceived: async (ids) => {
          const response = await fetch('https://my.prom.ua/api/v1/orders/set_status', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${promToken}`,
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ status: 'received', ids }),
            signal: AbortSignal.timeout(30_000),
          })
          if (!response.ok) return false
          const result = await response.json().catch(() => null)
          return promConfirmedAcceptance(result, ids)
        },
        save: async (order) => {
          const { data, error } = await admin
            .from('crm_orders')
            .update({ status: 'Принято' })
            .eq('id', order.id)
            .eq('platform', 'Пром')
            .eq('external_id', order.external_id)
            .eq('status', order.status)
            .eq('updated_at', order.updated_at)
            .select('id')
          if (error) throw error
          return data?.length === 1
        },
      })
      return Response.json(result.body, { status: result.status, headers: corsHeaders })
    } catch {
      return Response.json(
        {
          ok: false,
          message:
            'Не удалось подтвердить принятие. Обновите заказ и проверьте статус Prom перед повтором.',
        },
        { status: 502, headers: corsHeaders },
      )
    }
  }
  if (body.dismissCompletionExternalIds !== undefined) {
    if (!Array.isArray(body.dismissCompletionExternalIds)) {
      return Response.json(
        { ok: false, message: 'Неверный список заказов Prom для исключения из подтверждения.' },
        { status: 400, headers: corsHeaders },
      )
    }
    if (isScheduledRequest) {
      return Response.json(
        {
          ok: false,
          message: 'Исключение из подтверждения Prom доступно только пользователю CRM.',
        },
        { status: 403, headers: corsHeaders },
      )
    }
    if (
      body.completeExternalIds !== undefined ||
      body.acceptExternalIds !== undefined ||
      body.manual !== undefined ||
      body.externalId !== undefined
    ) {
      return Response.json(
        {
          ok: false,
          message: 'Нельзя совмещать исключение из подтверждения с другими действиями Prom.',
        },
        { status: 400, headers: corsHeaders },
      )
    }

    const requestedDismissalIds = [
      ...new Set(
        body.dismissCompletionExternalIds
          .map(text)
          .map((id) => id.replace(/^prom:/, '').trim())
          .filter(Boolean),
      ),
    ]
    if (
      requestedDismissalIds.length > 100 ||
      requestedDismissalIds.some((id) => !/^\d+$/.test(id))
    ) {
      return Response.json(
        { ok: false, message: 'Неверные ID заказов Prom для исключения из подтверждения.' },
        { status: 400, headers: corsHeaders },
      )
    }
    if (!requestedDismissalIds.length) {
      return Response.json(
        { ok: true, dismissed: 0, changedOrderIds: [] },
        { headers: corsHeaders },
      )
    }

    const crmExternalIds = requestedDismissalIds.map((id) => `prom:${id}`)
    const dismissedAt = new Date().toISOString()
    const { data: dismissedOrders, error: dismissError } = await admin
      .from('crm_orders')
      .update({ prom_completion_dismissed_at: dismissedAt })
      .eq('platform', 'Пром')
      .in('external_id', crmExternalIds)
      .select('id')
    if (dismissError) {
      return Response.json(
        { ok: false, message: dismissError.message },
        { status: 500, headers: corsHeaders },
      )
    }

    return Response.json(
      {
        ok: true,
        dismissed: dismissedOrders?.length ?? 0,
        changedOrderIds: (dismissedOrders ?? []).map((order) => order.id),
      },
      { headers: corsHeaders },
    )
  }

  if (body.completeExternalIds !== undefined && !Array.isArray(body.completeExternalIds)) {
    return Response.json(
      { ok: false, message: 'Неверный список заказов Prom для подтверждения.' },
      { status: 400, headers: corsHeaders },
    )
  }
  const requestedCompletionIds = Array.isArray(body.completeExternalIds)
    ? [
        ...new Set(
          body.completeExternalIds
            .map(text)
            .map((id) => id.replace(/^prom:/, '').trim())
            .filter(Boolean),
        ),
      ]
    : []
  if (requestedCompletionIds.length) {
    if (isScheduledRequest) {
      return Response.json(
        { ok: false, message: 'Подтверждение статусов Prom доступно только пользователю CRM.' },
        { status: 403, headers: corsHeaders },
      )
    }
    if (
      requestedCompletionIds.length > 100 ||
      requestedCompletionIds.some((id) => !/^\d+$/.test(id))
    ) {
      return Response.json(
        { ok: false, message: 'Неверные ID заказов Prom для подтверждения.' },
        { status: 400, headers: corsHeaders },
      )
    }

    const crmExternalIds = requestedCompletionIds.map((id) => `prom:${id}`)
    const { data: crmOrders, error: crmOrdersError } = await admin
      .from('crm_orders')
      .select('id, external_id, status, delivery, prom_completion_dismissed_at')
      .eq('platform', 'Пром')
      .in('external_id', crmExternalIds)
    if (crmOrdersError) {
      return Response.json(
        { ok: false, message: crmOrdersError.message },
        { status: 500, headers: corsHeaders },
      )
    }

    const byExternalId = new Map((crmOrders ?? []).map((order) => [order.external_id, order]))
    const crmOrderIds = (crmOrders ?? []).map((order) => order.id)
    const [{ data: itemRows, error: itemRowsError }, { data: returnRows, error: returnRowsError }] =
      crmOrderIds.length
        ? await Promise.all([
            admin
              .from('crm_order_items')
              .select('order_id, position, quantity')
              .in('order_id', crmOrderIds),
            admin
              .from('crm_order_item_returns')
              .select('order_id, item_position, returned_quantity')
              .in('order_id', crmOrderIds),
          ])
        : [
            { data: [], error: null },
            { data: [], error: null },
          ]
    if (itemRowsError || returnRowsError) {
      return Response.json(
        {
          ok: false,
          message:
            itemRowsError?.message ??
            returnRowsError?.message ??
            'Не удалось проверить возвраты заказов Prom.',
        },
        { status: 500, headers: corsHeaders },
      )
    }
    const returnedQuantityByPosition = new Map(
      (returnRows ?? []).map((row) => [
        `${row.order_id}:${row.item_position}`,
        number(row.returned_quantity),
      ]),
    )
    const itemsByOrderId = new Map<string, RecordValue[]>()
    for (const row of itemRows ?? []) {
      itemsByOrderId.set(row.order_id, [...(itemsByOrderId.get(row.order_id) ?? []), row])
    }
    const fullyReturnedOrderIds = new Set(
      crmOrderIds.filter((orderId) => {
        const items = itemsByOrderId.get(orderId) ?? []
        return (
          items.length > 0 &&
          items.every(
            (item) =>
              number(returnedQuantityByPosition.get(`${orderId}:${item.position}`)) >=
              number(item.quantity),
          )
        )
      }),
    )
    const invalidIds = requestedCompletionIds.filter((id) => {
      const order = byExternalId.get(`prom:${id}`)
      if (!order) return true
      const delivery = asRecord(order.delivery)
      const trackingStatus = text(delivery.trackingNormalizedStatus).trim().toLowerCase()
      const status = text(order.status).trim().toLowerCase()
      return (
        Boolean(order.prom_completion_dismissed_at) ||
        fullyReturnedOrderIds.has(order.id) ||
        trackingStatus !== 'delivered' ||
        /виконан|выполн|completed|delivered|скас|отмен|cancel|повер|возврат|return|refund/.test(
          status,
        )
      )
    })
    if (invalidIds.length) {
      return Response.json(
        {
          ok: false,
          message: `Нельзя подтвердить заказ(ы) Prom: ${invalidIds.join(', ')}. Проверьте актуальный статус доставки.`,
        },
        { status: 409, headers: corsHeaders },
      )
    }

    const promResponse = await fetch('https://my.prom.ua/api/v1/orders/set_status', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${promToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'delivered',
        ids: requestedCompletionIds.map(Number),
      }),
    })
    if (!promResponse.ok) {
      return Response.json(
        {
          ok: false,
          message: `Prom не изменил статус заказов (HTTP ${promResponse.status}).`,
        },
        { status: 502, headers: corsHeaders },
      )
    }

    const { data: updatedOrders, error: updateError } = await admin
      .from('crm_orders')
      .update({ status: 'Виконано' })
      .eq('platform', 'Пром')
      .in('external_id', crmExternalIds)
      .select('id')
    const updatedOrderRows = updatedOrders ?? []
    if (updateError || updatedOrderRows.length !== requestedCompletionIds.length) {
      return Response.json(
        {
          ok: false,
          message:
            'Prom изменил статус, но CRM не смогла полностью сохранить «Виконано». Запустите синхронизацию Prom.',
        },
        { status: 500, headers: corsHeaders },
      )
    }

    return Response.json(
      {
        ok: true,
        completed: updatedOrderRows.length,
        changedOrderIds: updatedOrderRows.map((order) => order.id),
      },
      { headers: corsHeaders },
    )
  }

  const fullSync = body.full === true
  const manual = asRecord(body.manual)
  const manualItems = Array.isArray(manual.items) ? manual.items.map(asRecord) : []
  const endpoint = requestedExternalId
    ? `https://my.prom.ua/api/v1/orders/${encodeURIComponent(requestedExternalId)}`
    : 'https://my.prom.ua/api/v1/orders/list?limit=100'
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${promToken}`, Accept: 'application/json' },
  })
  if (!response.ok)
    return Response.json(
      { ok: false, message: 'Prom не отдал заказы.', status: response.status },
      { status: 502, headers: corsHeaders },
    )

  const payload = asRecord(await response.json())
  const orders = requestedExternalId
    ? [asRecord(payload.order ?? payload)]
    : Array.isArray(payload.orders)
      ? payload.orders.map(asRecord)
      : []
  const externalIds = orders.map((order) => `prom:${text(order.id)}`).filter((id) => id !== 'prom:')
  let syncContext
  try {
    syncContext = await loadMarketplaceOrderSyncContext(admin, 'Пром', externalIds)
  } catch (error) {
    return Response.json(
      {
        ok: false,
        message: `Не удалось проверить состояние Prom-заказов: ${error instanceof Error ? error.message : String(error)}`,
      },
      { status: 500, headers: corsHeaders },
    )
  }
  const { deletedExternalIds, stateByExternalId } = syncContext
  const { orders: importableOrders, deletedSkipped } = excludeDeletedMarketplaceOrders(
    orders,
    deletedExternalIds,
    (order) => `prom:${text(order.id)}`,
  )
  const hashes = new Map<string, string>(
    await Promise.all(
      importableOrders.map(
        async (order) => [`prom:${text(order.id)}`, await sourceHash(order)] as const,
      ),
    ),
  )
  // Keep the original order digest first for scheduled sync and legacy records.
  const previousHash = (id: string) => stateByExternalId.get(id)?.source_hash ?? ''
  const candidates = importableOrders.filter(
    (order) =>
      requestedExternalId ||
      fullSync ||
      previousHash('prom:' + text(order.id)).split('|')[0] !==
        hashes.get(`prom:${text(order.id)}`),
  )
  const skippedUnchanged = importableOrders.length - candidates.length
  if (!candidates.length)
    return Response.json(
      {
        ok: true,
        received: orders.length,
        created: 0,
        updated: 0,
        skipped: skippedUnchanged,
        skippedUnchanged,
        deletedSkipped,
        changedOrderIds: [],
      },
      { headers: corsHeaders },
    )
  const candidateExternalIds = candidates.map((order) => `prom:${text(order.id)}`)
  const { data: existingRows, error: existingError } = await admin
    .from('crm_orders')
    .select('*')
    .in('external_id', candidateExternalIds)
  if (existingError)
    return Response.json(
      { ok: false, message: existingError.message },
      { status: 500, headers: corsHeaders },
    )
  const existingByExternalId = new Map((existingRows ?? []).map((row) => [row.external_id, row]))
  const candidateOrderIds = (existingRows ?? []).map((row) => row.id)
  const { data: existingItems, error: existingItemsError } = candidateOrderIds.length
    ? await admin
        .from('crm_order_items')
        .select(
          'order_id, position, product_name, size, image_url, quantity, price, cost, cost_usd, royalty_percent, royalty_amount, royalty_manual, marketplace_product_key, cost_manual, price_item_id',
        )
        .in('order_id', candidateOrderIds)
    : { data: [] }
  if (existingItemsError)
    return Response.json(
      { ok: false, message: existingItemsError.message },
      { status: 500, headers: corsHeaders },
    )
  const itemsByOrder = new Map<string, RecordValue[]>()
  for (const item of existingItems ?? [])
    itemsByOrder.set(item.order_id, [...(itemsByOrder.get(item.order_id) ?? []), item])
  let verifyNova = false
  const plans = new Map<string, { signature: string; sameItems: boolean; sameBuyer: boolean; reuse: (RecordValue | undefined)[] }>()
  for (const order of candidates) {
    const id = 'prom:' + text(order.id)
    const existing = existingByExternalId.get(id)
    const rows = itemsByOrder.get(existing?.id) ?? []
    const items = sourceItems(order)
    const [whole, goods, buyer, ...variants] = previousHash(id).split('|')
    const trusted = !!requestedExternalId && !!existing && stateByExternalId.get(id)?.order_id === existing.id && /^[a-f0-9]{64}$/.test(whole ?? '')
    const exact = trusted && whole === hashes.get(id)
    const buyerData = Object.fromEntries(Object.entries(order).filter(([key]) => /client|buyer|customer|email|phone|first_name|last_name/i.test(key)))
    const [goodsHash, buyerHash, ...keys] = await Promise.all([
      sourceHash([items, order.cpa_commission ?? null, order.date_created ?? order.created_at ?? null]),
      sourceHash(buyerData),
      ...items.map(item => sourceHash(Object.fromEntries(Object.entries(item).filter(([key]) =>
        !['quantity','amount','price','price_uah','priceUAH','unit_price','base_price','cost','total_price','subtotal','sum','cpa_commission'].includes(key))))),
    ])
    const reuse = keys.map((key, i) => trusted && (exact || key === variants[i])
      ? rows.find(row => Number(row.position) === i && row.product_name && row.marketplace_product_key) : undefined)
    const sameItems = trusted && (exact || goods === goodsHash) && rows.length === items.length && items.length > 0 &&
      items.every((item,i) => Number(rows.find(row=>Number(row.position)===i)?.quantity) === (number(pick(item,'quantity','amount')) || 1))
    const signature = [hashes.get(id), goodsHash, buyerHash, ...keys].join('|')
    plans.set(id, { signature, sameItems, sameBuyer: trusted && (exact || buyer === buyerHash), reuse })
    if (exact && sameItems && previousHash(id) === signature && candidates.length === 1) {
      return Response.json({ok:true, received:1, created:0, updated:0, changedOrderIds:[], itemsProcessed:false, verifyNova:promShipment(order, asRecord(existing?.delivery)).checkNova}, {headers:corsHeaders})
    }
  }
  const skipCatalog = !!requestedExternalId && [...plans.values()].every(plan => plan.sameItems)
  let priceCostSnapshots: Awaited<ReturnType<typeof loadPlatformPriceCostSnapshots>>
  let productFamilyMappings: Awaited<ReturnType<typeof loadMarketplaceFamilyMappings>>
  let usdRateSchedule: Awaited<ReturnType<typeof loadUsdRateSchedule>>
  try {
    if (skipCatalog) {
      priceCostSnapshots = new Map()
      productFamilyMappings = new Map()
      usdRateSchedule = []
    } else {
    ;[priceCostSnapshots, productFamilyMappings, usdRateSchedule] = await Promise.all([
      loadPlatformPriceCostSnapshots(admin, 'Пром'),
      loadMarketplaceFamilyMappings(admin, 'Пром'),
      loadUsdRateSchedule(admin),
    ])
    }
  } catch (error) {
    return Response.json(
      {
        ok: false,
        message: `Не удалось загрузить привязки себестоимости Prom: ${error instanceof Error ? error.message : String(error)}`,
      },
      { status: 500, headers: corsHeaders },
    )
  }
  const feedCoverage = requestedExternalId
    ? candidates.flatMap((order) => {
        const existing = existingByExternalId.get(`prom:${text(order.id)}`)
        const plan = plans.get('prom:' + text(order.id))
        if (plan?.sameItems) return []
        const previousItems = itemsByOrder.get(existing?.id) ?? []
        return sourceItems(order).map((item, position) => {
          const sourceName = text(item.name) || text(item.product_name) || 'Товар Prom'
          if (plan?.reuse[position]) return {hasImage:true, hasSize:true}
          const previous = previousItems.find((saved) => Number(saved.position) === position)
          const previousKey = text(previous?.marketplace_product_key)
          const legacyKeys = promLegacyProductKeys(item)
          const sameProduct = Boolean(previousKey) &&
            (legacyKeys.includes(previousKey) ||
              mappedFamilyKey(productFamilyMappings, legacyKeys) === previousKey)
          return {
            hasSize: Boolean(productSize(item, sourceName)),
            hasImage: Boolean(
              text(pick(item, 'image', 'image_url', 'imageUrl')) ||
              (sameProduct ? text(previous?.image_url) : ''),
            ),
          }
        })
      })
    : []
  // A targeted refresh does not need the entire XML catalogue when no product metadata is missing.
  const feedProducts = shouldLoadMarketplaceFeed(Boolean(requestedExternalId), feedCoverage, true)
    ? await productsFromPromFeed(Deno.env.get('PROM_PRODUCTS_FEED_URL'))
    : { byOfferId: new Map(), byUniqueAlias: new Map() }
  let created = 0
  let updated = 0
  let skipped = skippedUnchanged
  const changedOrderIds: string[] = []
  const productDetailsCache: PromProductCache = new Map()
  const productNameCache = new Map<string, Promise<ProductTranslationResult>>()
  const promClientCache = new Map<string, Promise<RecordValue | null>>()
  for (const order of candidates) {
    const promId = text(order.id)
    if (!promId) continue
    const externalId = `prom:${promId}`
    const existing = existingByExternalId.get(externalId) ?? null
    const plan = plans.get(externalId)!
    const existingOrder = asRecord(existing)
    const clientId = text(pick(order, 'client_id', 'clientId')).trim()
    const shouldResolvePromClient = Boolean(clientId) && (!existing || (Boolean(requestedExternalId) && (!plan.sameBuyer || !existing.customer || !existing.phone)))
    const promClient = shouldResolvePromClient
      ? await promClientById(clientId, promToken, promClientCache)
      : null
    const orderCustomer = customerName(order)
    const orderEmail = text(order.email) || text(order.client_email)
    const buyerName =
      promClientName(promClient ?? {}) ||
      (clientId ? text(existingOrder.customer) : '') ||
      orderCustomer
    const previousDelivery = asRecord(existing?.delivery)
    const rawDelivery = asRecord(pick(order, 'delivery', 'delivery_data'))
    const deliveryProvider = asRecord(order.delivery_provider_data)
    const {
      buyerPhone,
      recipientName: resolvedRecipientName,
      recipientPhone,
    } = resolvePromPhones(
      order,
      promClient ?? {},
      existingOrder,
      buyerName,
      previousDelivery,
      rawDelivery,
      deliveryProvider,
    )
    const buyerEmail =
      promClientEmail(promClient ?? {}) ||
      (clientId ? text(existingOrder.customer_email) : '') ||
      orderEmail
    // Массовая кнопка ищет только новые заказы. Старые обновляются только
    // отдельной кнопкой в карточке конкретного заказа.
    const providerRecipientAddress = asRecord(deliveryProvider.recipient_address)
    const paymentData = asRecord(order.payment_data)
    const savedPayment = paymentDetails(previousDelivery, {
      paymentMethod: readable(
        pick(order, 'payment_option', 'payment_method', 'payment_type', 'payment'),
      ),
      paymentStatus:
        text(pick(paymentData, 'status', 'payment_status', 'state')) ||
        text(pick(order, 'payment_status', 'payment_state')),
    })
    const rawOrderStatus = text(order.status)
    const { trackingNumber, checkNova } = promShipment(order, previousDelivery)
    if (requestedExternalId && checkNova) verifyNova = true
    const deliveryCarrier =
      readable(pick(order, 'delivery_option', 'delivery_service')) ||
      readable(pick(rawDelivery, 'service', 'provider', 'option')) ||
      text(previousDelivery.carrier) ||
      'Prom'
    const currentTtnHistory = uniqueHistory([
      ...historyValues(previousDelivery.ttnHistory),
      text(previousDelivery.ttn),
      trackingNumber,
    ])
    const ttnHistory = currentTtnHistory.filter(
      (ttn) => historyKey(ttn) !== historyKey(trackingNumber),
    )
    const orderStatus = (promStatusNames[rawOrderStatus.toLowerCase()] ?? rawOrderStatus) || 'Новий'
    const apiDeliveryStatus =
      readable(
        pick(deliveryProvider, 'status_name', 'statusName', 'unified_status', 'unifiedStatus'),
      ) ||
      readable(pick(rawDelivery, 'status', 'shipment_status', 'delivery_status', 'status_name')) ||
      text(pick(order, 'shipment_status', 'delivery_status'))
    const deliveryStatus =
      displayDeliveryStatus(apiDeliveryStatus) ||
      (text(previousDelivery.status) && text(previousDelivery.status) !== orderStatus
        ? text(previousDelivery.status)
        : 'Заплановано')
    const isPromFreeDelivery = order.has_order_promo_free_delivery === true
    const payer =
      deliveryPayer(pick(order, 'delivery_payer', 'shipping_payer', 'payer')) ||
      deliveryPayer(
        pick(rawDelivery, 'payer', 'delivery_payer', 'shipping_payer', 'payment_payer'),
      ) ||
      findDeliveryPayer(order) ||
      payerFromDeliveryOption(pick(order, 'delivery_option', 'delivery_service')) ||
      // В части заказов API Prom вообще не возвращает плательщика. Обычная
      // доставка Prom оплачивается получателем; промо-доставка — продавцом.
      (isPromFreeDelivery ? 'Отправитель' : 'Получатель')
    const deliveryText =
      readable(pick(order, 'delivery_address', 'address')) ||
      readable(pick(rawDelivery, 'address', 'full_address')) ||
      promRecipientAddress(providerRecipientAddress)
    const deliveryCity =
      readable(pick(order, 'delivery_city', 'city')) ||
      readable(rawDelivery.city) ||
      readable(pick(providerRecipientAddress, 'city_name', 'city')) ||
      text(previousDelivery.city)
    const deliveryAddress = deliveryText || text(previousDelivery.address)
    const currentAddressHistory = uniqueHistory([
      ...historyValues(previousDelivery.addressHistory),
      fullDeliveryAddress(text(previousDelivery.city), text(previousDelivery.address)),
      fullDeliveryAddress(deliveryCity, deliveryAddress),
    ])
    const addressHistory = currentAddressHistory.filter(
      (address) =>
        historyKey(address) !== historyKey(fullDeliveryAddress(deliveryCity, deliveryAddress)),
    )
    // Общая «delivery_cost» Prom может быть стоимостью для покупателя.
    // Для прибыли используем только отдельную сумму, которую платит продавец.
    const sellerDeliveryCost =
      pick(order, 'seller_delivery_cost', 'delivery_seller_cost', 'delivery_cost_seller') ??
      pick(rawDelivery, 'seller_cost', 'sender_cost', 'seller_delivery_cost')
    const hasSellerDeliveryCost =
      sellerDeliveryCost !== undefined && sellerDeliveryCost !== null && sellerDeliveryCost !== ''
    const installmentAccountingV2 = shouldUseSeparatedPromInstallmentAccounting(
      externalId,
      Boolean(existing),
      previousDelivery,
    )
    const protectLegacyFinancials = shouldProtectLegacyPromFinancials(
      Boolean(existing),
      installmentAccountingV2,
    )
    const orderLevelCommissionAmount = promOrderLevelCommission(order, 0, !installmentAccountingV2)
    const isWebsiteOrder = isPromWebsiteOrder(order)
    const isInstallmentPayment =
      hasPromInstallmentPayment(order) || previousDelivery.isInstallmentPayment === true
    const orderAmount = number(pick(order, 'price', 'full_price', 'amount'))
    const installmentCommissionAmount = promInstallmentCommissionAmount(order)
    // Existing manual/registry acquiring remains untouched, including approved old order.
    const seedInstallmentAcquiring =
      installmentAccountingV2 &&
      !existing &&
      isInstallmentPayment &&
      installmentCommissionAmount !== undefined &&
      manual.acquiring === undefined &&
      manual.acquiringPercent === undefined &&
      !/(?:скас|cancel|повер|return|refund)/i.test(orderStatus)
    const hasManualShipping = previousDelivery.shippingSource === 'manual'
    const promoShippingWaived =
      previousDelivery.promPromoShippingWaived === true ||
      shouldWaivePromPromoShippingForUnclaimedReturn({
        platform: 'Пром',
        orderStatus,
        delivery: previousDelivery,
      })
    const resolvedShipping = resolvePromShipping({
      hasManualShipping,
      manualShipping: number(existing?.shipping),
      hasSellerDeliveryCost,
      sellerDeliveryCost: number(sellerDeliveryCost),
      deliveryProvider: text(deliveryProvider.provider) || deliveryCarrier,
      isPromFreeDelivery,
      orderAmount,
      promoShippingWaived,
    })
    const { date, time } = dateParts(order.date_created ?? order.created_at)
    const orderUsdRate = usdRateForDate(usdRateSchedule, date)
    const data = {
      external_id: externalId,
      order_number: number(order.id),
      order_date: date,
      order_time: time,
      customer: buyerName,
      phone: buyerPhone,
      customer_email: buyerEmail || null,
      customer_comment: text(order.client_notes) || text(order.comment) || null,
      platform: 'Пром',
      status: orderStatus,
      shipping: resolvedShipping.shipping,
      acquiring:
        manual.acquiring !== undefined
          ? number(manual.acquiring)
          : seedInstallmentAcquiring
            ? (installmentCommissionAmount ?? 0)
            : number(existing?.acquiring),
      acquiring_percent:
        manual.acquiringPercent !== undefined
          ? manual.acquiringPercent === null
            ? null
            : number(manual.acquiringPercent)
          : seedInstallmentAcquiring
            ? orderAmount > 0
              ? ((installmentCommissionAmount ?? 0) / orderAmount) * 100
              : null
            : (existing?.acquiring_percent ?? null),
      delivery: {
        carrier: deliveryCarrier,
        ttn: trackingNumber,
        trackingDeletedTtn: text(previousDelivery.trackingDeletedTtn) || undefined,
        recipient: resolvedRecipientName || customerName(order),
        recipientPhone,
        city: deliveryCity,
        address: deliveryAddress,
        ttnHistory: ttnHistory.length ? ttnHistory : undefined,
        addressHistory: addressHistory.length ? addressHistory : undefined,
        status: deliveryStatus,
        payer,
        ...savedPayment,
        rozetkaPayOperationIds: Array.isArray(previousDelivery.rozetkaPayOperationIds)
          ? previousDelivery.rozetkaPayOperationIds.filter((value) => typeof value === 'string')
          : undefined,
        hasWebsiteCommission: isWebsiteOrder,
        isInstallmentPayment,
        promInstallmentAccountingV2: installmentAccountingV2 || undefined,
        shippingSource: resolvedShipping.shippingSource,
        promPromoShippingWaived:
          resolvedShipping.shippingSource === 'prom-promo' && promoShippingWaived ? true : undefined,
        ...preserveTracking(previousDelivery, deliveryCarrier, trackingNumber, {
          city: deliveryCity,
          address: deliveryAddress,
        }),
        printCheckedAt: text(previousDelivery.printCheckedAt) || undefined,
        printedAt: text(previousDelivery.printedAt) || undefined,
        labelEmailSentAt: text(previousDelivery.labelEmailSentAt) || undefined,
        labelEmailSentTtn: text(previousDelivery.labelEmailSentTtn) || undefined,
        labelEmailMessageId: text(previousDelivery.labelEmailMessageId) || undefined,
      },
    }
    let orderId = existing?.id
    const snapshotData = protectLegacyPromFinancialSnapshot(data, protectLegacyFinancials)
    const orderChanged =
      !existing ||
      !same(
        Object.fromEntries(Object.keys(snapshotData).map((key) => [key, existing[key]])),
        snapshotData,
      )
    if (orderId && orderChanged) {
      const { data: snapshotApplied, error } = await admin.rpc(
        'apply_crm_marketplace_order_snapshot',
        { p_order_id: orderId, p_data: snapshotData },
      )
      if (error || snapshotApplied !== true)
        return Response.json(
          {
            ok: false,
            message:
              error?.message ??
              'Не удалось обновить заказ Prom без изменения финансов платёжного реестра.',
          },
          { status: 500, headers: corsHeaders },
        )
      updated += 1
      changedOrderIds.push(orderId)
    } else if (!orderId) {
      const { data: inserted, error } = await admin
        .from('crm_orders')
        .insert(data)
        .select('id')
        .single()
      if (error || !inserted?.id) {
        const createdByOtherSync = await recoverConcurrentPromInsert(error, async () => {
          const { data: concurrentOrder, error: lookupError } = await admin
            .from('crm_orders')
            .select('id')
            .eq('platform', 'Пром')
            .eq('external_id', externalId)
            .maybeSingle()
          return lookupError ? null : (concurrentOrder?.id ?? null)
        })
        if (createdByOtherSync) {
          // The winner owns the item rows and sync-state write. Do not overwrite its work.
          // Without the winner's sync-state write, the next normal sync retries this order.
          skipped += 1
          continue
        }
        return Response.json(
          { ok: false, message: error?.message ?? 'Не удалось создать заказ Prom.' },
          { status: 500, headers: corsHeaders },
        )
      }
      orderId = inserted.id
      created += 1
    }
    if (!orderId) continue
    if (!existing) changedOrderIds.push(orderId)

    const currentItems = itemsByOrder.get(orderId) ?? []
    const byPosition = new Map((currentItems ?? []).map((item) => [item.position, item]))
    const byName = new Map((currentItems ?? []).map((item) => [item.product_name, item]))
    const variantKey = (marketplaceProductKey: string, size: string) =>
      marketplaceProductKey && size
        ? `${marketplaceProductKey}\u0000${size.trim().toLowerCase()}`
        : ''
    const byVariant = new Map(
      currentItems
        .map(
          (item) =>
            [variantKey(text(item.marketplace_product_key), text(item.size)), item] as const,
        )
        .filter(([key]) => Boolean(key)),
    )
    const manualByVariant = new Map(
      manualItems
        .map(
          (item) => [variantKey(text(item.marketplaceProductKey), text(item.size)), item] as const,
        )
        .filter(([key]) => Boolean(key)),
    )
    const items = sourceItems(order)
    const itemPrice = (item: RecordValue) => {
      const quantity = number(pick(item, 'quantity', 'amount')) || 1
      return firstNumber(
        pick(item, 'price', 'price_uah', 'priceUAH', 'unit_price', 'base_price', 'cost'),
        number(pick(item, 'total_price', 'subtotal', 'sum')) / quantity,
      )
    }
    const itemsAmount = items.reduce(
      (total, item) => total + itemPrice(item) * (number(pick(item, 'quantity', 'amount')) || 1),
      0,
    )
    const orderCommission = number(asRecord(order.cpa_commission).amount)
    let needsTranslationRetry = false
    // Older CRM orders keep their exact stored product, price, cost and royalty rows.
    // Delivery and order status still synchronize through the order snapshot above.
    if (items.length && !protectLegacyFinancials && !plan.sameItems) {
      const familyIdentities = await Promise.all(
        items.map((item, i) => plan.reuse[i] ? {familyKey:'',legacyKeys:[text(plan.reuse[i]?.marketplace_product_key)]} :
          resolvedPromFamilyIdentity(item, promToken, productFamilyMappings, productDetailsCache),
        ),
      )
      const familyConflicts = new Set<string>()
      for (const identity of familyIdentities) {
        if (!identity.familyKey) continue
        const remembered = await rememberMarketplaceFamily(
          admin,
          'Пром',
          identity.familyKey,
          identity.legacyKeys,
          productFamilyMappings,
        )
        if (!remembered) familyConflicts.add(identity.familyKey)
      }
      for (const familyKey of new Set(
        familyIdentities.map((identity) => identity.familyKey).filter(Boolean),
      )) {
        if (familyConflicts.has(familyKey)) continue
        const representativePosition = familyIdentities.findIndex(
          (identity) => identity.familyKey === familyKey,
        )
        const representative = items[representativePosition]
        const representativeName =
          text(representative?.name) || text(representative?.product_name) || 'Товар Prom'
        const promotion = await promoteFamilyPriceLink(
          admin,
          'Пром',
          familyKey,
          mappedLegacyKeys(productFamilyMappings, familyKey),
          priceCostSnapshots,
          representativeName,
          representative ? productSize(representative, representativeName) : '',
        )
        if (promotion.conflict) familyConflicts.add(familyKey)
      }

      const itemRows = await Promise.all(
        items.map(async (item, position) => {
          const sourceName = text(item.name) || text(item.product_name) || 'Товар Prom'
          const cached = plan.reuse[position]
          const [localizedName, apiSize] = cached ? [{name:text(cached.product_name), retry:false},text(cached.size)] as const : await Promise.all([
            resolvedUkrainianProductName(item, sourceName, promToken, productNameCache),
            resolvedProductSize(
              item,
              sourceName,
              promToken,
              feedProducts,
              productDetailsCache,
              Boolean(requestedExternalId),
            ),
          ])
          if (localizedName.retry) needsTranslationRetry = true
          const name = localizedName.name
          const quantity = number(pick(item, 'quantity', 'amount')) || 1
          const price = itemPrice(item)
          const identity = familyIdentities[position]
          const legacyMarketplaceProductKey = promProductKey(item)
          const canonicalMarketplaceProductKey =
            identity?.familyKey && !familyConflicts.has(identity.familyKey)
              ? identity.familyKey
              : ''
          const candidateMarketplaceKeys = [
            identity?.familyKey ?? '',
            legacyMarketplaceProductKey,
            ...(identity?.legacyKeys ?? []),
          ].filter(Boolean)
          const currentVariant = candidateMarketplaceKeys
            .map((key) => byVariant.get(variantKey(key, apiSize)))
            .find(Boolean)
          const manualVariant = candidateMarketplaceKeys
            .map((key) => manualByVariant.get(variantKey(key, apiSize)))
            .find(Boolean)
          const manualItem =
            manualVariant ??
            manualItems.find(
              (candidate) =>
                text(candidate.name) === name && (!apiSize || text(candidate.size) === apiSize),
            )
          const matchesCurrentVariant = (candidate: RecordValue | undefined) => {
            if (!candidate || (apiSize && text(candidate.size) !== apiSize)) return false
            if (!candidateMarketplaceKeys.length) return true
            const candidateKey = text(
              candidate.marketplace_product_key ?? candidate.marketplaceProductKey,
            )
            return candidateMarketplaceKeys.includes(candidateKey)
          }
          const namePrevious = byName.get(name)
          const positionPrevious = byPosition.get(position)
          const previous = cached ??
            currentVariant ??
            (matchesCurrentVariant(namePrevious) ? namePrevious : undefined) ??
            (matchesCurrentVariant(positionPrevious) ? positionPrevious : undefined)
          const itemCommission = commissionAmount(item)
          const cpaCommission =
            itemCommission ??
            (orderCommission && itemsAmount
              ? orderCommission * ((price * quantity) / itemsAmount)
              : 0)
          const orderLevelCommissionShare =
            orderLevelCommissionAmount && itemsAmount
              ? orderLevelCommissionAmount * ((price * quantity) / itemsAmount)
              : 0
          const hasApiCommission =
            itemCommission !== undefined ||
            orderCommission !== 0 ||
            orderLevelCommissionAmount !== 0
          const royaltyAmount = hasApiCommission
            ? number(cpaCommission) + orderLevelCommissionShare
            : (previous?.royalty_amount ?? null)
          // Фиксированные комиссии уровня заказа не входят в процент комиссии позиции.
          const royaltyPercent = hasApiCommission
            ? number(cpaCommission) === 0 || price * quantity === 0
              ? 0
              : (number(cpaCommission) / (price * quantity)) * 100
            : (previous?.royalty_percent ?? null)
          const royaltyManual =
            manualItem?.royaltyManual === true || previous?.royalty_manual === true
          const preservedRoyaltyPercent =
            manualItem?.royaltyManual === true
              ? manualItem.royaltyPercent
              : previous?.royalty_percent
          const preservedRoyaltyAmount =
            manualItem?.royaltyManual === true ? manualItem.royaltyAmount : previous?.royalty_amount
          // A missing value in Prom's response must never erase a manually saved size.
          const size = apiSize || text(previous?.size) || ''
          const previousMarketplaceProductKey = text(
            previous?.marketplace_product_key ?? previous?.marketplaceProductKey,
          )
          const resolvedMarketplaceProductKey =
            text(cached?.marketplace_product_key) || canonicalMarketplaceProductKey ||
            legacyMarketplaceProductKey ||
            previousMarketplaceProductKey
          const priceCostMatch = findPlatformPriceCostSnapshot(
            priceCostSnapshots,
            'Пром',
            resolvedMarketplaceProductKey,
            name,
            size,
          )
          const linkedPriceCost = priceCostMatch?.snapshot
          const imageUrl =
            productFromPromFeed(item, feedProducts)?.imageUrl ||
            text(pick(item, 'image', 'image_url', 'imageUrl')) ||
            text(previous?.image_url)
          const resolvedCost = resolvedOrderItemCost(previous, linkedPriceCost, orderUsdRate)
          return {
            order_id: orderId,
            position,
            product_name: name,
            size,
            image_url: imageUrl || null,
            quantity,
            price,
            cost: resolvedCost.cost,
            cost_usd: resolvedCost.costUsd,
            marketplace_product_key: resolvedMarketplaceProductKey || null,
            cost_manual: resolvedCost.costManual,
            price_item_id: resolvedCost.priceItemId,
            royalty_percent: royaltyManual ? (preservedRoyaltyPercent ?? null) : royaltyPercent,
            royalty_amount: royaltyManual ? (preservedRoyaltyAmount ?? null) : royaltyAmount,
            royalty_manual: royaltyManual,
          }
        }),
      )
      const comparableRows = itemRows.map(({ order_id: _orderId, ...item }) => item)
      const comparableCurrent = currentItems
        .map(({ order_id: _orderId, ...item }) => item)
        .sort((left, right) => number(left.position) - number(right.position))
      if (!same(comparableRows, comparableCurrent)) {
        const { error: replaceError } = await admin.rpc('replace_crm_order_items', {
          p_order_id: orderId,
          p_items: itemRows,
        })
        if (replaceError)
          return Response.json(
            { ok: false, message: replaceError.message },
            { status: 500, headers: corsHeaders },
          )
        if (!orderChanged) updated += 1
        changedOrderIds.push(orderId)
      } else if (orderChanged) changedOrderIds.push(orderId)
    }
    const sourceHashValue = plan.signature
    const syncStateHash = needsTranslationRetry ? `retry:${sourceHashValue ?? ''}` : sourceHashValue
    const { error: stateError } = await admin.from('crm_marketplace_order_sync_state').upsert({
      platform: 'Пром',
      external_id: externalId,
      order_id: orderId,
      source_hash: syncStateHash,
      synced_at: new Date().toISOString(),
    })
    if (stateError)
      return Response.json(
        { ok: false, message: stateError.message },
        { status: 500, headers: corsHeaders },
      )
  }
  return Response.json(
    {
      ok: true,
      received: orders.length,
      created,
      updated,
      skipped,
      skippedUnchanged: skipped,
      deletedSkipped,
      verifyNova,
      itemsProcessed: !skipCatalog,
      changedOrderIds: [...new Set(changedOrderIds)],
    },
    { headers: corsHeaders },
  )
})
