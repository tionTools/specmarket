<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useNow } from '@vueuse/core'
import type { User } from '@supabase/supabase-js'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { ArrowLeft, Link2, Plus } from '@lucide/vue'

import { excelPriceCatalog, type PriceItem } from '@/features/prices/priceCatalog'
import {
  currencyRateForDate,
  localDateKey,
  type CurrencyRateRow,
} from '@/features/prices/currencyRates'
import ProfitTable from '@/features/prices/ProfitTable.vue'
import { settings, type PriceSettings } from '@/features/prices/profitData'
import PricesTable from '@/features/prices/PricesTable.vue'
import { supabase } from '@/lib/supabase'
import {
  defaultMarketplaceEnabled,
  marketplaceEnabledFromRows,
  marketplacePlatforms,
} from '@/features/marketplaces/syncSettings'
import {
  clearPriceLinkNavigationIntent,
  loadPriceLinkNavigationIntent,
} from '@/features/prices/priceLinkNavigation'

type PriceField = 'usd' | 'costUah' | 'prom' | 'epic' | 'kastaOne' | 'kastaTwo' | 'kastaThree'
const sourceGroupIds = new Set([19, 31, 53, 57, 60, 64, 78, 97, 126, 148, 153, 168, 172, 178])
const epicQuestionValues: Record<number, number> = {
  13: 1400,
  32: 1170,
  34: 1250,
  35: 1300,
  36: 1300,
  38: 1110,
  40: 1750,
  45: 1485,
  46: 1200,
  61: 850,
  62: 2300,
  63: 2100,
  65: 1770,
  66: 1770,
  67: 1600,
  68: 1165,
  69: 1050,
  70: 1430,
  71: 1150,
  72: 1165,
  73: 1100,
  74: 850,
  75: 1600,
  76: 1050,
  77: 1050,
  79: 1540,
  80: 1150,
  81: 1050,
  82: 1165,
  83: 1430,
  84: 1950,
  85: 1100,
  87: 1050,
  88: 1600,
  89: 600,
  101: 50,
  102: 200,
  103: 250,
}

const storageKey = 'specmarket-crm-prices'
const route = useRoute()
const router = useRouter()
const savedCatalog = window.localStorage.getItem(storageKey)
const items = ref<PriceItem[]>(
  (savedCatalog
    ? (JSON.parse(savedCatalog) as PriceItem[])
    : structuredClone(excelPriceCatalog)
  ).map((item) => ({
    ...item,
    epic: item.epic ?? epicQuestionValues[item.id] ?? null,
    kind: item.kind ?? (sourceGroupIds.has(item.id) ? 'group' : 'item'),
  })),
)
const currencyRates = ref<CurrencyRateRow[]>([])
const today = useNow({ interval: 60_000 })
const usdRate = computed(() =>
  currencyRateForDate(currencyRates.value, localDateKey(today.value), 0),
)
const rateError = ref('')
const catalogSaveError = ref('')
const catalogLoadFailed = ref(false)
const draggedItemId = ref<number | null>(null)
const editingCell = ref<string | null>(null)
const user = ref<User | null>(null)
const email = ref('')
const password = ref('')
const authError = ref('')
const isLoading = ref(false)
const showPassword = ref(false)
const isGuest = computed(() => user.value?.email?.toLowerCase() === 'guest@gmail.com')
const marketplaceEnabled = ref(defaultMarketplaceEnabled())
const isMarketplaceSettingsLoaded = ref(false)
const marketplaceSettingsError = ref('')
const pausedMarketplaces = computed(() =>
  marketplacePlatforms.filter((platform) => !marketplaceEnabled.value[platform]),
)

type LinkPlatform = 'Пром' | 'Эпицентр' | 'Каста'
const queryText = (value: unknown) => (typeof value === 'string' ? value : '')
const linkPlatform = computed<LinkPlatform | null>(() => {
  const platform = queryText(route.query.linkPlatform)
  return ['Пром', 'Эпицентр', 'Каста'].includes(platform) ? (platform as LinkPlatform) : null
})
const linkProductKey = computed(() => queryText(route.query.linkProductKey))
const linkOrderRemoteId = computed(() => queryText(route.query.linkOrderRemoteId))
const linkPosition = computed(() => {
  const position = Number(queryText(route.query.linkPosition))
  return Number.isInteger(position) && position >= 0 ? position : null
})
const linkTitle = computed(() => queryText(route.query.linkTitle))
const linkSize = computed(() => queryText(route.query.linkSize))
const linkMode = computed(
  () => route.query.linkMode === '1' && Boolean(linkPlatform.value && linkProductKey.value),
)
const manualProductId = computed(() => queryText(route.query.manualProductId))
const manualSelectMode = computed(
  () => route.query.manualSelect === '1' && Boolean(manualProductId.value),
)
const manualOrderPriceSelectionStorageKey = 'specmarket-crm-manual-order-price-selection'
const linkedPriceItemId = ref<string | null>(null)
const linkedPriceItem = computed(
  () => items.value.find((item) => item.remoteId === linkedPriceItemId.value) ?? null,
)
const linkedPriceCostUah = computed(() => {
  const item = linkedPriceItem.value
  if (!item) return null
  return item.usd === null ? item.costUah : item.usd * usdRate.value
})
const linkError = ref('')
const isLinking = ref(false)

async function restorePendingPriceLinkNavigation() {
  if (linkMode.value || manualSelectMode.value) return
  const pendingQuery = loadPriceLinkNavigationIntent()
  if (!pendingQuery) return
  await router.replace({ path: '/prices', query: pendingQuery })
}

onBeforeRouteLeave(() => {
  clearPriceLinkNavigationIntent()
})

const deletedItems = new WeakSet<PriceItem>()
const persistedCatalogSignatures = new Map<string, string>()
let savePromise: Promise<void> | null = null
let saveRequested = false

function catalogPayload(item: PriceItem, position: number) {
  return {
    legacy_id: item.id,
    position,
    kind: item.kind ?? 'item',
    name: item.name,
    usd: item.usd,
    cost_uah: item.costUah,
    prom: item.prom,
    epic: item.epic,
    kasta_regular: item.kastaOne,
    kasta_recommended: item.kastaTwo,
    kasta_sale: item.kastaThree,
  }
}

async function persistCatalog() {
  if (!supabase || !user.value) return
  const snapshot = [...items.value]
  for (const [position, item] of snapshot.entries()) {
    if (deletedItems.has(item)) continue
    const payload = catalogPayload(item, position)
    const signature = JSON.stringify(payload)
    if (item.remoteId) {
      if (persistedCatalogSignatures.get(item.remoteId) === signature) continue
      const { error } = await supabase
        .from('crm_price_items')
        .update(payload)
        .eq('id', item.remoteId)
      if (error) throw new Error(`Не удалось сохранить «${item.name}»: ${error.message}`)
      persistedCatalogSignatures.set(item.remoteId, signature)
      continue
    }

    const { data, error } = await supabase
      .from('crm_price_items')
      .insert(payload)
      .select('id')
      .single()
    if (error || !data)
      throw new Error(`Не удалось добавить «${item.name}»: ${error?.message ?? 'нет ответа'}`)

    if (deletedItems.has(item) || !items.value.includes(item)) {
      const { error: deleteError } = await supabase
        .from('crm_price_items')
        .delete()
        .eq('id', data.id)
      if (deleteError)
        throw new Error(`Не удалось удалить отменённую позицию: ${deleteError.message}`)
      continue
    }

    item.remoteId = data.id
    persistedCatalogSignatures.set(data.id, signature)
  }
}

function save() {
  if (isGuest.value || !supabase || !user.value) return Promise.resolve()
  saveRequested = true
  if (savePromise) return savePromise

  savePromise = (async () => {
    try {
      while (saveRequested) {
        saveRequested = false
        await persistCatalog()
      }
      catalogSaveError.value = ''
    } catch (error) {
      catalogSaveError.value = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      savePromise = null
      if (saveRequested) void save()
    }
  })()
  // Most edit handlers do not await save(); still surface failures without unhandled rejections.
  void savePromise.catch(() => {})
  return savePromise
}

async function loadCurrencyRates() {
  if (!supabase || !user.value) return
  const { data, error } = await supabase
    .from('crm_currency_rates')
    .select('effective_from, rate')
    .eq('currency', 'USD')
    .order('effective_from', { ascending: false })
  if (error) {
    currencyRates.value = []
    rateError.value = `Не удалось загрузить историю курса: ${error.message}`
    return
  }
  currencyRates.value = (data ?? []).map((row) => ({
    effective_from: String(row.effective_from),
    rate: Number(row.rate),
  }))
  rateError.value = currencyRates.value.length ? '' : 'История курса USD пуста. Добавьте курс.'
}

async function loadMarketplaceSettings() {
  if (!supabase) return
  marketplaceSettingsError.value = ''
  try {
    const { data, error } = await supabase
      .from('crm_marketplace_settings')
      .select('platform, enabled')
    if (error) throw error
    marketplaceEnabled.value = marketplaceEnabledFromRows(data ?? [])
  } catch (failure) {
    marketplaceSettingsError.value = `Не удалось загрузить настройки маркетплейсов: ${failure instanceof Error ? failure.message : String(failure)}`
  } finally {
    isMarketplaceSettingsLoaded.value = true
  }
}

async function signIn() {
  if (!supabase) return
  authError.value = ''
  isLoading.value = true
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.value,
    password: password.value,
  })
  isLoading.value = false
  if (error) authError.value = error.message
  else {
    user.value = data.user
    await Promise.all([loadCatalog(), loadMarketplaceSettings()])
  }
}

async function loadCatalog() {
  if (!supabase || !user.value) return
  const { data, error } = await supabase.from('crm_price_items').select('*').order('position')
  if (error || !data) {
    catalogLoadFailed.value = true
    catalogSaveError.value = `Не удалось загрузить цены: ${error?.message ?? 'нет ответа'}`
    return
  }
  catalogLoadFailed.value = false
  persistedCatalogSignatures.clear()
  if (data.length) {
    items.value = data.map((row) => ({
      id: row.legacy_id ?? Date.now(),
      remoteId: row.id,
      kind: row.kind,
      name: row.name,
      usd: row.usd,
      costUah: row.cost_uah,
      prom: row.prom,
      epic: row.epic,
      kastaOne: row.kasta_regular,
      kastaTwo: row.kasta_recommended,
      kastaThree: row.kasta_sale,
    }))
    items.value.forEach((item, position) => {
      if (item.remoteId)
        persistedCatalogSignatures.set(
          item.remoteId,
          JSON.stringify(catalogPayload(item, position)),
        )
    })
    catalogSaveError.value = ''
  } else await save()
  await loadCurrencyRates()
  await loadCurrentPriceLink()
}

function isCanonicalPriceFamilyKey(platform: LinkPlatform, key: string) {
  return (
    (platform === 'Пром' && key.startsWith('variation_group:')) ||
    (platform === 'Эпицентр' && key.startsWith('model:'))
  )
}

async function resolvePriceLinkTargetKey(platform: LinkPlatform, key: string) {
  if (!supabase || platform === 'Каста' || isCanonicalPriceFamilyKey(platform, key)) return key

  const { data, error } = await supabase
    .from('crm_marketplace_product_families')
    .select('family_key')
    .eq('platform', platform)
    .eq('marketplace_product_key', key)
    .maybeSingle()
  if (error) throw new Error(error.message)

  return String(data?.family_key ?? '').trim() || key
}

async function priceLinkRowsForTarget(
  platform: LinkPlatform,
  targetKey: string,
  priceItemId: string,
  now: string,
) {
  const canonicalRow = {
    platform,
    marketplace_product_key: targetKey,
    price_item_id: priceItemId,
    product_title: linkTitle.value || null,
    size: linkSize.value || null,
    updated_at: now,
  }
  if (!supabase || !isCanonicalPriceFamilyKey(platform, targetKey)) return [canonicalRow]

  const { data: familyMappings, error: familyError } = await supabase
    .from('crm_marketplace_product_families')
    .select('marketplace_product_key')
    .eq('platform', platform)
    .eq('family_key', targetKey)
  if (familyError) throw new Error(familyError.message)

  const legacyKeys = [
    ...new Set(
      (familyMappings ?? [])
        .map((mapping) => String(mapping.marketplace_product_key ?? '').trim())
        .filter((key) => key && key !== targetKey),
    ),
  ]
  if (!legacyKeys.length) return [canonicalRow]

  const { data: legacyLinks, error: legacyError } = await supabase
    .from('crm_product_price_links')
    .select('marketplace_product_key, product_title, size')
    .eq('platform', platform)
    .in('marketplace_product_key', legacyKeys)
  if (legacyError) throw new Error(legacyError.message)

  return [
    canonicalRow,
    ...(legacyLinks ?? []).map((link) => ({
      platform,
      marketplace_product_key: String(link.marketplace_product_key),
      price_item_id: priceItemId,
      product_title: link.product_title ?? null,
      size: link.size ?? null,
      updated_at: now,
    })),
  ]
}

async function loadCurrentPriceLink() {
  linkedPriceItemId.value = null
  linkError.value = ''
  if (!supabase || !user.value || !linkMode.value || !linkPlatform.value || !linkProductKey.value)
    return

  try {
    const targetKey = await resolvePriceLinkTargetKey(linkPlatform.value, linkProductKey.value)
    const { data, error } = await supabase
      .from('crm_product_price_links')
      .select('price_item_id')
      .eq('platform', linkPlatform.value)
      .eq('marketplace_product_key', targetKey)
      .maybeSingle()
    if (error) throw new Error(error.message)
    linkedPriceItemId.value = data?.price_item_id ?? null
  } catch (error) {
    linkError.value = `Не удалось загрузить текущую привязку: ${
      error instanceof Error ? error.message : String(error)
    }`
  }
}

function returnQuery() {
  if (manualSelectMode.value) return { returnManualDraft: '1' }
  return {
    ...(route.query.returnOrder ? { returnOrder: route.query.returnOrder } : {}),
    ...(route.query.returnSearch ? { returnSearch: route.query.returnSearch } : {}),
    ...(route.query.returnRegistry ? { returnRegistry: route.query.returnRegistry } : {}),
  }
}

async function selectManualPriceItem(item: PriceItem) {
  if (
    isGuest.value ||
    item.kind === 'group' ||
    !item.remoteId ||
    !manualSelectMode.value ||
    !manualProductId.value
  )
    return
  const costUsd = item.usd ?? 0
  const costUah = item.usd === null ? Number(item.costUah ?? 0) : 0
  window.sessionStorage.setItem(
    manualOrderPriceSelectionStorageKey,
    JSON.stringify({
      productId: manualProductId.value,
      priceItemId: item.remoteId,
      name: item.name,
      costUsd,
      costUah,
    }),
  )
  await router.push({ path: '/', query: { returnManualDraft: '1' } })
}

function handlePriceItemAction(item: PriceItem) {
  if (manualSelectMode.value) {
    void selectManualPriceItem(item)
    return
  }
  void linkPriceItem(item)
}

async function linkPriceItem(item: PriceItem) {
  if (
    !supabase ||
    !user.value ||
    isGuest.value ||
    isLinking.value ||
    item.kind === 'group' ||
    !item.remoteId ||
    !linkMode.value ||
    !linkPlatform.value ||
    !linkProductKey.value
  )
    return

  linkError.value = ''
  isLinking.value = true
  if (savePromise) {
    try {
      await savePromise
    } catch (error) {
      isLinking.value = false
      linkError.value = `Не удалось сохранить себестоимость в «Ценах»: ${error instanceof Error ? error.message : String(error)}`
      return
    }
  }
  const { data: savedPriceItem, error: priceError } = await supabase
    .from('crm_price_items')
    .select('usd, cost_uah')
    .eq('id', item.remoteId)
    .maybeSingle()
  if (
    priceError ||
    !savedPriceItem ||
    (savedPriceItem.usd === null ? null : Number(savedPriceItem.usd)) !== item.usd ||
    (savedPriceItem.cost_uah === null ? null : Number(savedPriceItem.cost_uah)) !== item.costUah
  ) {
    isLinking.value = false
    linkError.value =
      'Не удалось подтвердить сохранение себестоимости в «Ценах». Повторите после сохранения.'
    return
  }
  let targetLinkProductKey = linkProductKey.value
  try {
    targetLinkProductKey = await resolvePriceLinkTargetKey(linkPlatform.value, linkProductKey.value)
  } catch (error) {
    isLinking.value = false
    linkError.value = `Не удалось определить семейную привязку товара: ${
      error instanceof Error ? error.message : String(error)
    }`
    return
  }

  let currentOrderItem: {
    id: string
    orderId: string
    position: number
    cost_manual: boolean
    marketplaceProductKey: string
    priceItemId: string | null
    cost: number
    costUsd: number
    orderDate: string
  } | null = null
  if (linkOrderRemoteId.value && linkPosition.value !== null) {
    const [itemResult, orderResult] = await Promise.all([
      supabase
        .from('crm_order_items')
        .select(
          'id, order_id, position, product_name, marketplace_product_key, price_item_id, cost_manual, cost, cost_usd',
        )
        .eq('order_id', linkOrderRemoteId.value)
        .eq('position', linkPosition.value)
        .maybeSingle(),
      supabase
        .from('crm_orders')
        .select('order_date')
        .eq('id', linkOrderRemoteId.value)
        .maybeSingle(),
    ])
    const { data, error } = itemResult
    if (error || orderResult.error || !data) {
      isLinking.value = false
      linkError.value = `Не удалось найти текущую позицию заказа: ${
        error?.message ?? orderResult.error?.message ?? 'позиция не найдена'
      }`
      return
    }
    const currentMarketplaceProductKey = String(data.marketplace_product_key ?? '').trim()
    const currentProductName = String(data.product_name ?? '')
    if (
      (currentMarketplaceProductKey &&
        currentMarketplaceProductKey !== linkProductKey.value &&
        currentMarketplaceProductKey !== targetLinkProductKey) ||
      (!currentMarketplaceProductKey && linkTitle.value && currentProductName !== linkTitle.value)
    ) {
      isLinking.value = false
      linkError.value =
        'Позиция заказа изменилась во время привязки. Вернитесь в заказ и откройте привязку заново.'
      return
    }
    currentOrderItem = {
      id: String(data.id),
      orderId: String(data.order_id),
      position: Number(data.position),
      cost_manual: data.cost_manual === true,
      marketplaceProductKey: currentMarketplaceProductKey,
      priceItemId: data.price_item_id === null ? null : String(data.price_item_id),
      cost: Number(data.cost ?? 0),
      costUsd: Number(data.cost_usd ?? 0),
      orderDate: String(orderResult.data?.order_date ?? ''),
    }
  }

  const costUsd = savedPriceItem.usd === null ? 0 : Number(savedPriceItem.usd)
  const orderUsdRate = currentOrderItem
    ? currencyRateForDate(currencyRates.value, currentOrderItem.orderDate, 0)
    : 0
  if (currentOrderItem && costUsd > 0 && orderUsdRate <= 0) {
    isLinking.value = false
    linkError.value =
      'Нет курса USD на дату заказа. Добавьте курс в «Ценах» перед обновлением себестоимости.'
    return
  }
  const now = new Date().toISOString()
  let mappingRows: Awaited<ReturnType<typeof priceLinkRowsForTarget>>
  try {
    mappingRows = await priceLinkRowsForTarget(
      linkPlatform.value,
      targetLinkProductKey,
      item.remoteId,
      now,
    )
  } catch (error) {
    isLinking.value = false
    linkError.value = `Не удалось подготовить семейную перепривязку: ${
      error instanceof Error ? error.message : String(error)
    }`
    return
  }

  const isRefreshingCurrentLink =
    Boolean(currentOrderItem) && linkedPriceItemId.value === item.remoteId
  const shouldUpdateMapping =
    !currentOrderItem ||
    currentOrderItem.marketplaceProductKey !== targetLinkProductKey ||
    linkedPriceItemId.value !== item.remoteId
  if (currentOrderItem) {
    const cost =
      savedPriceItem.usd === null ? Number(savedPriceItem.cost_uah ?? 0) : costUsd * orderUsdRate
    const updatePayload: Record<string, unknown> = {
      marketplace_product_key: targetLinkProductKey,
      price_item_id: item.remoteId,
    }
    if (
      currentOrderItem.cost_manual &&
      isRefreshingCurrentLink &&
      !window.confirm(
        'Себестоимость этой позиции изменена вручную. Заменить её актуальной себестоимостью из «Цен»?',
      )
    ) {
      isLinking.value = false
      return
    }
    if (!currentOrderItem.cost_manual || isRefreshingCurrentLink) {
      updatePayload.cost = cost
      updatePayload.cost_usd = costUsd
      if (currentOrderItem.cost_manual) updatePayload.cost_manual = false
    }
    const { data: updatedItem, error: itemError } = await supabase
      .from('crm_order_items')
      .update(updatePayload)
      .eq('id', currentOrderItem.id)
      .eq('order_id', currentOrderItem.orderId)
      .eq('position', currentOrderItem.position)
      .select('id')
      .maybeSingle()
    if (itemError || !updatedItem) {
      isLinking.value = false
      linkError.value = `Не удалось обновить выбранную позицию заказа: ${
        itemError?.message ?? 'позиция не найдена'
      }`
      return
    }
  }

  if (shouldUpdateMapping) {
    const { error: mappingError } = await supabase
      .from('crm_product_price_links')
      .upsert(mappingRows, { onConflict: 'platform,marketplace_product_key' })
    if (mappingError) {
      if (currentOrderItem) {
        const restorePayload: Record<string, unknown> = {
          marketplace_product_key: currentOrderItem.marketplaceProductKey || null,
          price_item_id: currentOrderItem.priceItemId,
          cost: currentOrderItem.cost,
          cost_usd: currentOrderItem.costUsd,
          cost_manual: currentOrderItem.cost_manual,
        }
        const { data: restoredItem, error: restoreError } = await supabase
          .from('crm_order_items')
          .update(restorePayload)
          .eq('id', currentOrderItem.id)
          .eq('order_id', currentOrderItem.orderId)
          .eq('position', currentOrderItem.position)
          .select('id')
          .maybeSingle()
        if (restoreError || !restoredItem) {
          isLinking.value = false
          linkError.value = `Не удалось сохранить привязку: ${mappingError.message}. Компенсация позиции заказа также не удалась: ${restoreError?.message ?? 'позиция не найдена'}`
          return
        }
      }
      isLinking.value = false
      linkError.value = `Не удалось сохранить привязку: ${mappingError.message}. Позиция заказа восстановлена.`
      return
    }
  }

  linkedPriceItemId.value = item.remoteId

  isLinking.value = false
  clearPriceLinkNavigationIntent()
  await router.push({ path: '/', query: returnQuery() })
}

onMounted(async () => {
  window.scrollTo({ top: 0, left: 0 })
  await restorePendingPriceLinkNavigation()
  if (!supabase) {
    authError.value = 'Нет настроек Supabase в опубликованной версии сайта.'
    return
  }
  const { data } = await supabase.auth.getSession()
  user.value = data.session?.user ?? null
  if (user.value) await Promise.all([loadCatalog(), loadMarketplaceSettings()])
  await nextTick()
  window.scrollTo({ top: 0, left: 0 })
})

function formatPrice(value: number | null) {
  if (value === null) return ''
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace('.', ',')
}

function createItem(): PriceItem {
  return {
    id: Date.now(),
    name: 'Новая позиция',
    usd: null,
    costUah: null,
    prom: null,
    epic: null,
    kastaOne: null,
    kastaTwo: null,
    kastaThree: null,
  }
}

function addItem() {
  if (isGuest.value) return
  items.value = [createItem(), ...items.value]
  void save()
}

function insertItemAfter(targetId: number) {
  if (isGuest.value) return
  const targetIndex = items.value.findIndex((item) => item.id === targetId)
  if (targetIndex < 0) return

  const nextItems = [...items.value]
  nextItems.splice(targetIndex + 1, 0, createItem())
  items.value = nextItems
  void save()
}

function addGroup() {
  if (isGuest.value) return
  const item: PriceItem = {
    id: Date.now(),
    kind: 'group',
    name: 'Новая группа товаров',
    usd: null,
    costUah: null,
    prom: null,
    epic: null,
    kastaOne: null,
    kastaTwo: null,
    kastaThree: null,
  }
  items.value = [item, ...items.value]
  void save()
}

async function deleteItem(itemId: number) {
  if (isGuest.value) return
  const removedIndex = items.value.findIndex((item) => item.id === itemId)
  const removed = items.value[removedIndex]
  if (!removed) return

  deletedItems.add(removed)
  items.value = items.value.filter((item) => item.id !== itemId)

  if (removed.remoteId && supabase) {
    const { error } = await supabase.from('crm_price_items').delete().eq('id', removed.remoteId)
    if (error) {
      deletedItems.delete(removed)
      const restoredItems = [...items.value]
      restoredItems.splice(Math.min(removedIndex, restoredItems.length), 0, removed)
      items.value = restoredItems
      window.alert(`Не удалось удалить позицию: ${error.message}`)
      return
    }
    persistedCatalogSignatures.delete(removed.remoteId)
  }

  await save()
}

function confirmDelete(item: PriceItem) {
  if (isGuest.value) return
  const label = item.kind === 'group' ? 'группу' : 'позицию'
  if (window.confirm(`Удалить ${label} «${item.name}»?`)) deleteItem(item.id)
}

function startDragging(itemId: number) {
  draggedItemId.value = itemId
}

function moveItem(targetId: number) {
  if (isGuest.value) return
  const sourceId = draggedItemId.value
  if (sourceId === null || sourceId === targetId) return
  const sourceIndex = items.value.findIndex((item) => item.id === sourceId)
  const targetIndex = items.value.findIndex((item) => item.id === targetId)
  if (sourceIndex < 0 || targetIndex < 0) return
  const reorderedItems = [...items.value]
  const [source] = reorderedItems.splice(sourceIndex, 1)
  if (!source) return
  reorderedItems.splice(targetIndex, 0, source)
  items.value = reorderedItems
  draggedItemId.value = null
  save()
}

function updateName(item: PriceItem, event: Event) {
  if (isGuest.value) return
  item.name = (event.target as HTMLInputElement).value
  save()
}

function getCellKey(item: PriceItem, field: string) {
  return `${item.id}-${field}`
}

async function toggleNameEdit(item: PriceItem, event: KeyboardEvent) {
  if (isGuest.value) return
  const key = getCellKey(item, 'name')
  if (editingCell.value === key) {
    updateName(item, event)
    editingCell.value = null
    return
  }
  editingCell.value = key
  await nextTick()
  ;(event.target as HTMLInputElement).select()
}

async function togglePriceEdit(item: PriceItem, field: PriceField, event: KeyboardEvent) {
  if (isGuest.value) return
  if (field === 'costUah' && item.usd !== null) return
  const key = getCellKey(item, field)
  if (editingCell.value === key) {
    updatePrice(item, field, event)
    editingCell.value = null
    return
  }
  editingCell.value = key
  await nextTick()
  ;(event.target as HTMLInputElement).select()
}

function finishEdit(item: PriceItem, field: 'name' | PriceField, event: Event) {
  if (editingCell.value !== getCellKey(item, field)) return
  if (field === 'name') updateName(item, event)
  else updatePrice(item, field, event)
  editingCell.value = null
}

function updatePrice(item: PriceItem, key: PriceField, event: Event) {
  if (isGuest.value) return
  const input = event.target as HTMLInputElement
  const value = input.value === '' ? null : Number(input.value.replace(',', '.'))
  item[key] = Number.isFinite(value) ? value : null
  save()
}
const pricing = ref(false)
const pricingSettings = ref<PriceSettings | null>(null)
const pricingError = ref('')
const previousRate = computed(() => {
 const date = localDateKey(today.value)
 return Number(currencyRates.value.filter(r=>r.effective_from<=date && Number(r.rate)>0).sort((a,b)=>b.effective_from.localeCompare(a.effective_from))[1]?.rate??0)
})
async function openPricing(){
 pricing.value=true
 pricingError.value=''
 if(pricingSettings.value)return
 try{pricingSettings.value=await settings()}catch{pricingError.value='Не удалось загрузить настройки расчёта. Нажмите «Рентабельность» ещё раз.'}
}
</script>

<template>
  <div class="min-h-screen bg-slate-50 text-slate-900">
    <RouterLink
      class="fixed left-0 top-1/2 z-50 flex -translate-y-1/2 flex-col items-center rounded-r-xl border border-l-0 border-blue-200 bg-white px-2 py-3 text-xs font-bold leading-4 text-blue-700 shadow-lg transition hover:bg-blue-50"
      :to="{ path: '/', query: returnQuery() }"
      title="Вернуться к заказам"
      ><span>К</span><span class="h-2" aria-hidden="true"></span><span>З</span><span>А</span
      ><span>К</span><span>А</span><span>З</span><span>А</span><span>М</span></RouterLink
    >
    <div class="mx-auto max-w-[96rem] px-4 py-8 sm:px-6 lg:px-8">
      <header class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <RouterLink
            class="text-sm font-semibold text-emerald-700 hover:text-emerald-800"
            :to="{ path: '/', query: returnQuery() }"
          >
            <ArrowLeft class="mr-1 inline size-4" aria-hidden="true" /> К заказам
          </RouterLink>
          <p class="mt-5 text-xs font-bold tracking-[0.2em] text-emerald-700">SPECMARKET CRM</p>
          <h1 class="mt-2 text-3xl font-semibold tracking-tight sm:text-4xl">
            Цены и себестоимость
          </h1>
          <p class="mt-2 text-sm text-slate-500">
            Входные цены и расчёт рентабельности по площадкам.
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <RouterLink
            class="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-800 shadow-sm hover:bg-emerald-100"
            to="/epicentr-royalty"
          >
            Роялти Эпицентр
          </RouterLink>
          <RouterLink
            v-if="user"
            class="rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm font-semibold text-sky-800 shadow-sm hover:bg-sky-100"
            to="/currency-rates"
            :title="rateError || 'Открыть изменение и историю курса USD'"
          >
            Изменить курс · {{ usdRate > 0 ? `${formatPrice(usdRate)} ₴` : '—' }}
          </RouterLink>
          <button
            v-if="!isGuest"
            class="rounded-xl bg-emerald-700 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-800"
            type="button"
            @click="addItem"
          >
            <Plus class="mr-1 inline size-4" aria-hidden="true" /> Добавить позицию
          </button>
          <button
            v-if="!isGuest"
            class="rounded-xl border border-emerald-200 bg-white px-4 py-3 text-sm font-semibold text-emerald-800 shadow-sm hover:bg-emerald-50"
            type="button"
            @click="addGroup"
          >
            <Plus class="mr-1 inline size-4" aria-hidden="true" /> Добавить группу
          </button>
          <div class="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm">
            Позиций: <strong>{{ items.length }}</strong>
          </div>
        </div>
      </header>
      <p
        v-if="catalogSaveError"
        class="mt-4 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-800"
        role="alert"
      >
        {{ catalogSaveError }}
        <button
          class="ml-2 underline"
          type="button"
          @click="catalogLoadFailed ? loadCatalog() : save()"
        >
          {{ catalogLoadFailed ? 'Повторить загрузку' : 'Повторить сохранение' }}
        </button>
      </p>

      <p v-if="marketplaceSettingsError" class="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800" role="alert">
        {{ marketplaceSettingsError }}
        <button class="ml-2 font-semibold underline" type="button" @click="loadMarketplaceSettings">Повторить</button>
      </p>
      <p v-if="pausedMarketplaces.length" class="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        Автообновление на паузе: {{ pausedMarketplaces.join(', ') }}. Колонки цен скрыты, значения сохранены; ручная синхронизация доступна.
      </p>
      <section
        v-if="!user"
        class="mt-7 max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
      >
        <h2 class="text-xl font-semibold">Вход в CRM</h2>
        <p class="mt-2 text-sm text-slate-500">
          Войди под общим аккаунтом, чтобы видеть общие цены на всех устройствах.
        </p>
        <form class="mt-5 space-y-3" @submit.prevent="signIn">
          <input
            v-model="email"
            required
            class="w-full rounded-lg border border-slate-200 px-3 py-2"
            placeholder="Email"
            type="email"
          />
          <div class="relative">
            <input
              v-model="password"
              required
              class="w-full rounded-lg border border-slate-200 px-3 py-2 pr-20"
              placeholder="Пароль"
              :type="showPassword ? 'text' : 'password'"
            /><button
              class="absolute inset-y-0 right-0 px-3 text-sm text-slate-500 hover:text-emerald-700"
              type="button"
              @click="showPassword = !showPassword"
            >
              {{ showPassword ? 'Скрыть' : 'Показать' }}
            </button>
          </div>
          <p v-if="authError" class="text-sm text-rose-700">{{ authError }}</p>
          <button
            class="w-full rounded-xl bg-emerald-700 px-4 py-3 font-semibold text-white"
            :disabled="isLoading"
            type="submit"
          >
            {{ isLoading ? 'Входим…' : 'Войти' }}
          </button>
        </form>
      </section>

      <p
        v-if="user && isGuest"
        class="mt-5 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm font-medium text-sky-900"
      >
        Гостевой режим: доступен только просмотр цен и себестоимости.
      </p>
      <section
        v-if="user && (linkMode || manualSelectMode)"
        class="mt-5 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-4 text-sm text-emerald-950 shadow-sm"
      >
        <div class="flex items-start gap-3">
          <Link2 class="mt-0.5 size-5 shrink-0 text-emerald-700" aria-hidden="true" />
          <div>
            <p v-if="manualSelectMode" class="font-semibold">
              Выберите позицию из «Цен» для ручного заказа.
            </p>
            <p v-else class="font-semibold">
              Привязать товар: <strong>{{ linkTitle || 'Без названия' }}</strong>
              <span v-if="linkSize"> · размер {{ linkSize }}</span>
              <span v-if="linkPlatform"> · {{ linkPlatform }}</span>
            </p>
            <p class="mt-1 text-xs text-emerald-800">
              {{
                manualSelectMode
                  ? 'Название и себестоимость подтянутся в форму заказа; количество и цену продажи вы задаёте сами.'
                  : 'Найдите эталонную строку себестоимости и нажмите «Привязать».'
              }}
            </p>
            <p v-if="linkError" class="mt-2 text-sm font-semibold text-rose-700">{{ linkError }}</p>
          </div>
        </div>
      </section>
      <section v-if="user" class="mt-7 rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div
          v-if="linkMode"
          class="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-200 px-4 py-3 text-sm"
        >
          <span class="font-semibold text-slate-600">Привязано к:</span>
          <strong v-if="linkedPriceItem" class="text-emerald-800">{{
            linkedPriceItem.name
          }}</strong>
          <span v-else class="font-medium text-orange-700">пока не привязано</span>
          <div
            v-if="linkedPriceItem"
            class="ml-auto flex items-center gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 font-semibold tabular-nums text-slate-800"
          >
            <span
              ><span class="mr-1 text-slate-500">$</span
              >{{ linkedPriceItem.usd === null ? '—' : formatPrice(linkedPriceItem.usd) }}</span
            >
            <span
              ><span class="mr-1 text-slate-500">₴</span
              >{{ linkedPriceCostUah === null ? '—' : formatPrice(linkedPriceCostUah) }}</span
            >
          </div>
          <span class="text-xs text-slate-500"
            >Нажмите «Обновить» у привязанной строки, чтобы обновить себестоимость этой позиции.
            Ручная себестоимость сохранится.</span
          >
        </div>
        <p v-if="!isMarketplaceSettingsLoaded" class="px-4 py-6 text-sm text-slate-500">Загрузка настроек маркетплейсов…</p>
        <div v-if="!linkMode && !manualSelectMode && user" class="flex gap-2 p-3">
          <button class="rounded-lg border px-4 py-2" :class="!pricing && 'bg-emerald-700 text-white'" @click="pricing=false">Себестоимость</button>
          <button class="rounded-lg border px-4 py-2" :class="pricing && 'bg-emerald-700 text-white'" @click="openPricing">Рентабельность</button>
        </div>
        <div v-if="pricing && !linkMode && !manualSelectMode">
          <ProfitTable v-if="pricingSettings && !catalogLoadFailed" :items="items" :guest="isGuest" :config="pricingSettings" :rate="usdRate" :previous="previousRate" @updated="pricingSettings={...pricingSettings,...$event}" />
          <p v-else class="p-3">{{pricingError || catalogSaveError || 'Загрузка настроек…'}}</p>
        </div>
        <PricesTable
          v-else
          :marketplace-enabled="marketplaceEnabled"
          :items="items"
          :usd-rate="usdRate"
          :editing-cell="editingCell"
          :guest="isGuest"
          :link-mode="linkMode"
          :select-mode="manualSelectMode"
          :linked-price-item-id="linkedPriceItemId"
          @start-dragging="startDragging"
          @move-item="moveItem"
          @insert-item-after="insertItemAfter"
          @confirm-delete="confirmDelete"
          @toggle-name-edit="toggleNameEdit"
          @toggle-price-edit="togglePriceEdit"
          @finish-edit="finishEdit"
          @link-item="handlePriceItemAction"
        />
      </section>
      <p class="mt-3 text-xs text-slate-500">
        Если заполнена цена в $, «Вход, ₴» = цена в $ × курс. Без долларовой цены «Вход, ₴»
        заполняется вручную.
      </p>
    </div>
  </div>
</template>

<style scoped>
.catalog-cell[readonly]:focus {
  outline: none;
  box-shadow: 0 0 0 2px #60a5fa;
}

.catalog-cell:not([readonly]) {
  outline: none;
  background-color: #fffbeb;
  box-shadow: 0 0 0 2px #fbbf24;
}
</style>
