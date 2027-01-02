<script setup lang="ts">
import { sheetQueue } from '@/features/orders/sheetQueue'
import {
  computed,
  type ComputedRef,
  nextTick,
  onMounted,
  onScopeDispose,
  reactive,
  ref,
  toRaw,
  useTemplateRef,
  watch,
} from 'vue'
import type { RealtimeChannel, User } from '@supabase/supabase-js'
import { useRoute, useRouter } from 'vue-router'
import { preloadPriorityRoutes } from '@/router'
import {
  watchDebounced,
  useClipboard,
  useDocumentVisibility,
  useEventListener,
  useFileDialog,
  useOnline,
  useSessionStorage,
  useTimeoutFn,
  useWindowScroll,
} from '@vueuse/core'
import {
  getOrderLifecycleState,
  hasActualFinancialResult as hasActualShipmentFinancialResult,
  hasPhysicalShipmentMovement,
  includeInUnpaidShipment,
  includeInTurnoverReport,
  isOrderVisibleInMainList,
  isPreShipmentEpicentrCancellation,
  isReturnLifecycleState,
} from '../features/orders/shipment-accounting'
import {
  getNetOrderAmount,
  getNetOrderCost,
  getNetRoyalty,
  getProductRoyalty,
  getRemainingQuantity,
} from '../features/orders/financials'
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ArrowUp,
  Copy,
  ExternalLink,
  Globe2,
  Link2,
  LogOut,
  Mail,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Truck,
  Upload,
  X,
} from '@lucide/vue'
import * as XLSX from 'xlsx'

import { demoOrders } from '@/features/orders/demoOrders'
import {
  deliveryTtnForClipboard,
  displayCarrier,
  displayDeliveryAddress,
  formatDeliveryTtn,
  formatUkrainianPhone,
  orderBusinessPlatform,
} from '@/features/orders/display'
import {
  currentReturnTrackingStatus,
  deliveryReturnStatus,
  expectedReturnLabel,
  returnDestinationLabel,
} from '@/features/orders/delivery-tracking'
import type {
  Delivery,
  Order,
  OrderProduct,
  Platform,
  ShipmentHistoryEntry,
  ShipmentRelation,
} from '@/features/orders/types'
import {
  clearRemoteOrdersSessionCache,
  readRemoteOrdersSessionCache,
  writeRemoteOrdersSessionCache,
} from '@/features/orders/remoteOrdersSessionCache'
import {
  chunks,
  fetchAllOrderItemReturns,
  fetchAllRemoteOrderRows,
  fetchAllRemoteOrderVersions,
  type OrderItemReturnRow,
} from '@/features/orders/remoteOrderQueries'
import { supabase } from '@/lib/supabase'
import { marketplaceEnabledFromRows } from '@/features/marketplaces/syncSettings'
import PlatformLogo from '@/components/ui/PlatformLogo.vue'
import CarrierLogo from '@/components/ui/CarrierLogo.vue'
import { reapplyRegistryPreview } from '@/features/orders/registry-preview'
import { currencyRateForDate, type CurrencyRateRow } from '@/features/prices/currencyRates'
import { savePriceLinkNavigationIntent } from '@/features/prices/priceLinkNavigation'
import PrintRegistry from '@/features/orders/PrintRegistry.vue'
import NovaWaybillDialog from '@/features/orders/NovaWaybillDialog.vue'
import BankBalancesCard from '@/features/banking/BankBalancesCard.vue'
import DirectPaymentReminder from '@/features/banking/DirectPaymentReminder.vue'
import { useBankingMonitor } from '@/features/banking/useBankingMonitor'
import type { BankPaymentEvent } from '@/features/banking/types'
import {
  registryAmountIdentifiers,
  registryImportIdentifiers,
  type RegistryImportIdentifier,
} from '@/features/banking/registryImportIdentifiers'

const storageKey = 'specmarket-crm-demo-orders'
const registryDraftNavigationStorageKey = 'specmarket-crm-registry-navigation'
const knownRemoteOrderIdsStorageKey = 'specmarket-crm-known-remote-orders'
const unopenedNewOrdersStorageKey = 'specmarket-crm-unopened-new-orders'
const newOrderNotificationsStorageKey = 'specmarket-crm-new-order-notifications'
const labelReminderStorageKey = 'specmarket-crm-label-reminders-v1'
const orderListPeriodStorageKey = 'specmarket-crm-order-list-month-period'
const orderListDatesStorageKey = 'specmarket-crm-order-list-dates'
const manualOrderPriceDraftStorageKey = 'specmarket-crm-manual-order-price-draft'
const manualOrderPriceSelectionStorageKey = 'specmarket-crm-manual-order-price-selection'
const route = useRoute()
const router = useRouter()
const orderDialog = useTemplateRef<HTMLDialogElement>('orderDialog')
const pricePickerDialog = useTemplateRef<HTMLDialogElement>('pricePickerDialog')
const bankBalancesCard = useTemplateRef<InstanceType<typeof BankBalancesCard>>('bankBalancesCard')
const { copy, copied, isSupported: isClipboardSupported } = useClipboard({ copiedDuring: 0 })
const {
  files: promRegistryFiles,
  open: openPromRegistryFilePicker,
  reset: resetPromRegistryFilePicker,
} = useFileDialog({
  accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  multiple: false,
})
const {
  files: orderLabelFiles,
  open: openOrderLabelFilePicker,
  reset: resetOrderLabelFilePicker,
} = useFileDialog({
  accept: '.pdf,application/pdf',
  multiple: false,
})
const documentVisibility = useDocumentVisibility()
const isOnline = useOnline()
const { y: windowScrollY } = useWindowScroll()
const registryDraftNavigation = useSessionStorage<string | null>(
  registryDraftNavigationStorageKey,
  null,
)
const searchQuery = ref('')
const debouncedSearchQuery = ref('')
watchDebounced(searchQuery, (value) => { debouncedSearchQuery.value = value }, { debounce: 200 })
watch(searchQuery, (value) => {
  if (!value.trim()) debouncedSearchQuery.value = ''
})
const searchLimit = ref(50)
watch(debouncedSearchQuery, () => { searchLimit.value = 50 })
const platformFilter = ref<'all' | Platform>('all')
type OrderListPeriod = 'day' | 'week' | 'decade' | 'month' | 'last30' | 'custom' | `month:${string}`
function loadOrderListPeriod(): OrderListPeriod {
  const saved = window.localStorage.getItem(orderListPeriodStorageKey)
  if (saved === 'day' || saved === 'week' || saved === 'decade' || saved === 'month' ||
      saved === 'last30' || saved === 'custom' ||
      (saved?.startsWith('month:') && /^\d{4}-(0[1-9]|1[0-2])$/.test(saved.slice(6)))) {
    return saved as OrderListPeriod
  }
  return 'month'
}

const orderListPeriod = ref<OrderListPeriod>(loadOrderListPeriod())
const orderListFrom = ref('')
const orderListTo = ref('')
const orderListDate = ref('')
const customDateFields = { orderListFrom, orderListTo }
type CustomDateField = keyof typeof customDateFields
const customDateDisplay = reactive<Record<CustomDateField, string>>({
  orderListFrom: '',
  orderListTo: '',
})
const customDatePickers = {
  orderListFrom: useTemplateRef<HTMLInputElement>('orderListFromPicker'),
  orderListTo: useTemplateRef<HTMLInputElement>('orderListToPicker'),
}
watch(orderListPeriod, (period) => {
  if (period === 'day') {
    const yesterday = startOfLocalDay(new Date())
    yesterday.setDate(yesterday.getDate() - 1)
    orderListDate.value = inputDate(yesterday)
  }
  savePreference(orderListPeriodStorageKey, period)
})
const isComparingPreviousPeriod = ref(false)
const isPlatformSummaryExpanded = ref(false)
const isShowingCancellations = ref(false)
const isShowingReturns = ref(false)
const isShowingUnshipped = ref(false)
const isShowingUnpaidOnly = ref(false)
const isShowingNotInExcel = ref(false)
const expandedOrderId = ref<string | number | null>(null)
const deletingOrderId = ref<string | number | null>(null)
const user = ref<User | null>(null)
const kytUsdRate = ref<number | null>(null)
const kytUsdFetchedAt = ref<string | null>(null)
const kytUsdError = ref('')
const isUpdatingKytUsdRate = ref(false)
const kytUsdUpdatedLabel = computed(() =>
  kytUsdFetchedAt.value
    ? new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Europe/Kyiv',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(kytUsdFetchedAt.value)).replace(',', '')
    : '',
)

async function loadKytUsdRate() {
  if (!supabase || !user.value) return
  const { data, error } = await supabase
    .from('crm_kyt_usd_rate')
    .select('sell_rate,fetched_at')
    .eq('id', 'USD/UAH')
    .maybeSingle()
  if (error) {
    kytUsdError.value = 'Не удалось загрузить сохранённый курс КИТ Обмін.'
    return
  }
  kytUsdRate.value = data ? Number(data.sell_rate) : null
  kytUsdFetchedAt.value = data?.fetched_at ?? null
  kytUsdError.value = ''
}

async function updateKytUsdRate() {
  if (!supabase || !user.value || isGuest.value || isUpdatingKytUsdRate.value) return
  isUpdatingKytUsdRate.value = true
  kytUsdError.value = ''
  try {
    const { data, error } = await supabase.functions.invoke('kyt-usd-rate', { body: {} })
    if (error || !data?.rate || !data?.fetchedAt)
      throw new Error(data?.error || 'Не удалось обновить курс КИТ Обмін.')
    kytUsdRate.value = Number(data.rate)
    kytUsdFetchedAt.value = data.fetchedAt
  } catch (error) {
    kytUsdError.value =
      error instanceof Error ? error.message : 'Не удалось обновить курс КИТ Обмін.'
  } finally {
    isUpdatingKytUsdRate.value = false
  }
}
const email = ref('')
const password = ref('')
const authError = ref('')
const isSigningIn = ref(false)
const showPassword = ref(false)
const editingOrderCell = ref<string | null>(null)
const selectedOrderCell = ref<string | null>(null)
const editingOrderValue = ref<Record<string, string>>({})
const editingManualOrderId = ref<string | number | null>(null)
const isSavingOrderDraft = ref(false)
const orderDraftError = ref('')
const manualPriceItems = ref<ManualPriceItem[]>([])
const manualPriceSearch = ref('')
const manualPriceError = ref('')
const isLoadingManualPrices = ref(false)
const manualPriceProductId = ref<string | null>(null)
const matchingManualPriceItems = computed(() => {
  const query = manualPriceSearch.value.trim().toLowerCase()
  return query
    ? manualPriceItems.value.filter((item) => item.name.toLowerCase().includes(query))
    : manualPriceItems.value
})
let manualPriceAbortController: AbortController | null = null
const commentEditorOrderId = ref<string | number | null>(null)
const editingInternalCommentOrderId = ref<string | number | null>(null)
const editingInternalCommentValue = ref<Record<string, string>>({})
const currencyRates = ref<CurrencyRateRow[]>([])
const linkedPriceProductKeys = ref(new Set<string>())
const isSyncingEpicentr = ref(false)
const isSyncingProm = ref(false)
const isSyncingKasta = ref(false)
const isSyncingAllPlatforms = ref(false)
const isSyncingDelivery = ref(false)
const syncingDeliveryOrderId = ref<string | null>(null)
const labelEmailOrderId = ref<Order['id'] | null>(null)
const labelEmailErrorByOrderId = ref<Record<string, string>>({})
const isSendingLabelEmail = ref(false)
const isMarketplaceSyncBusy = computed(
  () =>
    isSyncingAllPlatforms.value ||
    isSyncingEpicentr.value ||
    isSyncingProm.value ||
    isSyncingKasta.value,
)
const isApplyingPromRegistry = ref(false)
const isConfirmingPromDelivered = ref(false)
const isDismissingPromDelivered = ref(false)
const selectedPromDeliveredOrderIds = ref(new Set<string>())
const syncEpicentrMessage = ref('')
const syncNoticeVisible = ref(false)
const inlineActionNotice = ref<{ key: string; text: string } | null>(null)
let inlineActionNoticeKey = ''
const { start: restartInlineActionNoticeTimer } = useTimeoutFn(
  () => {
    if (inlineActionNotice.value?.key === inlineActionNoticeKey) inlineActionNotice.value = null
  },
  1800,
  { immediate: false },
)

function showInlineActionNotice(key: string, text: string) {
  inlineActionNotice.value = { key, text }
  inlineActionNoticeKey = key
  restartInlineActionNoticeTimer()
}
type PromRegistryEntry = {
  orderNumber: string
  paymentAmount: number
  acquiring: number
  hasAcquiring: boolean
  operations?: Array<{
    id: string
    paymentAmount: number
    acquiring: number
    isReversal: boolean
  }>
}
type RegistrySource = 'RozetkaPay' | 'NovaPay' | 'Kasta' | 'Укрпочта' | 'Meest Express'
type RegistryKeyType = 'orderNumber' | 'ttn'
type RegistryDraftNavigation = {
  entries: PromRegistryEntry[]
  fileName: string
  source: RegistrySource
  keyType: RegistryKeyType
  importIdentifiers: RegistryImportIdentifier[]
}
type UnopenedNewOrder = {
  remoteId: string
  orderId: string
  platform: Platform
}
type ManualPriceItem = {
  id: string
  name: string
  usd: number | null
  costUah: number | null
}
type ManualOrderPriceDraftState = {
  draft: Order
  editingId: string | number | null
  productId: string
}
type ManualOrderPriceSelection = {
  productId: string
  priceItemId: string
  name: string
  costUsd: number
  costUah: number
}
const promRegistryEntries = ref<PromRegistryEntry[]>([])
const promRegistryFileName = ref('')
const promRegistryError = ref('')
const isPromRegistryDraft = ref(false)
const registrySource = ref<RegistrySource | null>(null)
const registryKeyType = ref<RegistryKeyType>('orderNumber')
const promRegistryImportIdentifiers = ref<RegistryImportIdentifier[]>([])
const promRegistryOriginalFinancials = new Map<
  string | number,
  { paymentAmount: number; acquiring: number; acquiringPercent: number | undefined }
>()
const promRegistryExpectedFinancials = new Map<
  string | number,
  { paymentAmount: number; acquiring: number }
>()
const promRegistryPendingOperationIds = new Map<string | number, string[]>()
const promRegistryNewFields = ref(new Set<string>())
const promRegistryMismatchedFields = ref(new Set<string>())
const promRegistryExistingFinancials = ref({ complete: 0, partial: 0 })
const expandedRegistryOrderIds = ref<Array<string | number>>([])
const printRegistryMode = ref<'draft' | 'history' | null>(null)
const printRegistryOrderIds = ref<Array<string | number>>([])
const isUpdatingPrintRegistry = ref(false)
const isPreparingPrintRegistry = ref(false)
const isCheckingRegistryTtn = ref(false)
const registryTtnProgress = ref({ checked: 0, total: 0 })
const registryTtnMessage = ref('')
let printRegistryGeneration = 0
let registryTtnController: AbortController | null = null
const returnEditorOrderId = ref<string | number | null>(null)
const returnDraftQuantities = ref<Record<string, string>>({})
const returnDraftDate = ref(new Date().toISOString().slice(0, 10))
const isSavingReturn = ref(false)
const isUpdatingSpreadsheetOrderId = ref<string | null>(null)
let persistenceQueue: Promise<void> = Promise.resolve()
const pendingLocalOrderSaves = new Map<string, number>()
const deferredRemoteOrderIds = new Set<string>()
const { start: restartSyncNoticeCleanupTimer, stop: stopSyncNoticeCleanupTimer } = useTimeoutFn(
  () => {
    syncEpicentrMessage.value = ''
  },
  500,
  { immediate: false },
)
const { start: restartSyncNoticeTimer, stop: stopSyncNoticeTimer } = useTimeoutFn(
  () => {
    syncNoticeVisible.value = false
    restartSyncNoticeCleanupTimer()
  },
  30000,
  { immediate: false },
)
let ordersRealtimeChannel: RealtimeChannel | undefined
let realtimeRefreshTimer: ReturnType<typeof window.setTimeout> | undefined
let realtimeReconnectTimer: ReturnType<typeof window.setTimeout> | undefined
let reconciliationTimer: ReturnType<typeof window.setTimeout> | undefined
let isReconciliationRunning = false
let reconciliationRequestedWhileRunning = false
let startupCacheReconciliationPending = false
let lastReconciliationAt = 0
let realtimeReconnectAttempt = 0
const realtimeReconnectDelays = [5_000, 10_000, 20_000, 30_000] as const
const pendingRemoteOrderIds = new Set<string>()
const newOrderToasts = ref<Array<{ id: number; text: string }>>([])
const newOrderNotificationsEnabled = ref(
  window.localStorage.getItem(newOrderNotificationsStorageKey) !== 'false',
)
watch(newOrderNotificationsEnabled, (value) => {
  savePreference(newOrderNotificationsStorageKey, String(value))
})
let nextNewOrderToastId = 0
let audioContext: AudioContext | undefined
const stopAudioUnlockListeners = ['pointerdown', 'click', 'keydown'].map((event) =>
  useEventListener(window, event, unlockNewOrderSound),
)

function dismissNewOrderToastsOnPointerDown() {
  if (newOrderToasts.value.length) newOrderToasts.value = []
}

const ordersRealtimeSubscribed = ref(false)
const realtimeStatusDetail = ref('')
let isAutomaticOrdersRefreshActive = false
let isRealtimeRestarting = false
const remoteOrderVersions = new Map<string, string>()
const localRemoteOrderRevisions = new Map<string, number>()
const targetedOrdersBatchSize = 100
const isGuest = computed(() => user.value?.email?.toLowerCase() === 'guest@gmail.com')

function persistConfirmedRemoteOrdersSessionCache(
  cacheOrders: Order[],
  cacheVersions = remoteOrderVersions,
) {
  const userId = user.value?.id
  if (!userId) return
  writeRemoteOrdersSessionCache(userId, cacheOrders, cacheVersions)
}

function persistRemoteOrdersSessionCache() {
  if (editingOrderCell.value || pendingLocalOrderSaves.size) return
  const cacheOrders = orders.value.map((order) =>
    cloneOrder(orderWithRegistryFinancialsRestored(order)),
  )
  persistConfirmedRemoteOrdersSessionCache(cacheOrders)
}

function playToastSound(payment = false) {
  if (!audioContext || audioContext.state !== 'running') return
  try {
    for (const delay of payment ? [0, 0.28, 0.56] : [0]) {
      const oscillator = audioContext.createOscillator()
      oscillator.connect(audioContext.destination)
      oscillator.start(audioContext.currentTime + delay)
      oscillator.stop(audioContext.currentTime + delay + (payment ? 0.12 : 0.2))
    }
  } catch {}
}

const bankingMonitor = useBankingMonitor({
  supabase,
  user,
  isGuest,
  isOnline,
  documentVisibility,
  onPayment: notifyBankPayment,
  onJournalChange: () => void bankBalancesCard.value?.refreshJournal(),
})
const bankCaches = bankingMonitor.caches
const bankTotalBalance = bankingMonitor.totalBalance

function usdRateForOrderDate(orderDate: string) {
  return currencyRateForDate(currencyRates.value, orderDate, 0)
}

function showSyncMessage(message: string) {
  stopSyncNoticeTimer()
  stopSyncNoticeCleanupTimer()
  syncEpicentrMessage.value = message
  syncNoticeVisible.value = true
  restartSyncNoticeTimer()
}

function showSyncError(message: string) {
  stopSyncNoticeTimer()
  stopSyncNoticeCleanupTimer()
  syncEpicentrMessage.value = message
  syncNoticeVisible.value = true
}

// Ручное изменение поля сохраняется асинхронно. Синхронизация не должна
// читать старую версию заказа из базы и затем вернуть в него нули.
async function waitForPendingSaves(): Promise<boolean> {
  try {
    await persistenceQueue
    return true
  } catch (error) {
    console.error('Не удалось сохранить изменения перед синхронизацией:', error)
    showSyncError('Не удалось сохранить изменения. Синхронизация не запускалась.')
    return false
  }
}

const platformOptions: Platform[] = ['Пром', 'Эпицентр', 'Каста', 'Р/С', 'Сайт']
const newOrderNotificationPlatforms: Platform[] = ['Пром', 'Эпицентр', 'Каста']

function readStoredStringArray(key: string) {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]')
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function readStoredUnopenedOrders() {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(unopenedNewOrdersStorageKey) ?? '[]',
    )
    if (!Array.isArray(value)) return []
    return value.filter((item): item is UnopenedNewOrder => {
      if (!item || typeof item !== 'object') return false
      const entry = item as Partial<UnopenedNewOrder>
      return (
        typeof entry.remoteId === 'string' &&
        typeof entry.orderId === 'string' &&
        platformOptions.includes(entry.platform as Platform)
      )
    })
  } catch {
    return []
  }
}

let hasRemoteOrderBaseline = window.localStorage.getItem(knownRemoteOrderIdsStorageKey) !== null
let knownRemoteOrderIds = new Set(readStoredStringArray(knownRemoteOrderIdsStorageKey))
const unopenedNewOrders = ref<UnopenedNewOrder[]>(readStoredUnopenedOrders())
function isSpreadsheetOrderCopied(order: Order) {
  return order.excelCopied === true
}

async function setSpreadsheetOrderCopied(order: Order, copied: boolean) {
  if (!supabase || isGuest.value || !order.remoteId || isUpdatingSpreadsheetOrderId.value)
    return false
  isUpdatingSpreadsheetOrderId.value = order.remoteId
  try {
    const { data, error } = await supabase.rpc('set_crm_orders_excel_copied', {
      p_order_ids: [order.remoteId],
      p_copied: copied,
    })
    if (error || data !== 1) {
      showSyncError(error?.message ?? 'Не удалось сохранить отметку Excel в CRM.')
      return false
    }
    order.excelCopied = copied
    return true
  } finally {
    isUpdatingSpreadsheetOrderId.value = null
  }
}

function savePreference(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch (error) {
    console.warn('Настройка останется в памяти вкладки', key, error)
  }
}

function persistNewOrderTracking() {
  savePreference(
    knownRemoteOrderIdsStorageKey,
    JSON.stringify([...knownRemoteOrderIds]),
  )
  savePreference(unopenedNewOrdersStorageKey, JSON.stringify(unopenedNewOrders.value))
}

function registerRemoteOrders(
  remoteOrders: Array<{ remoteId: string; orderId: string; platform: Platform }>,
) {
  const currentRemoteIds = new Set(remoteOrders.map((order) => order.remoteId))
  const pendingByRemoteId = new Map(
    unopenedNewOrders.value.map((order) => [order.remoteId, order] as const),
  )
  if (hasRemoteOrderBaseline) {
    for (const order of remoteOrders) {
      if (
        !knownRemoteOrderIds.has(order.remoteId) &&
        newOrderNotificationPlatforms.includes(order.platform)
      )
        pendingByRemoteId.set(order.remoteId, order)
    }
  }
  unopenedNewOrders.value = [...pendingByRemoteId.values()].filter(
    (order) =>
      currentRemoteIds.has(order.remoteId) &&
      newOrderNotificationPlatforms.includes(order.platform),
  )
  knownRemoteOrderIds = currentRemoteIds
  hasRemoteOrderBaseline = true
  persistNewOrderTracking()
}

function registerRefreshedRemoteOrders(
  remoteOrders: Array<{ remoteId: string; orderId: string; platform: Platform }>,
) {
  const pendingByRemoteId = new Map(
    unopenedNewOrders.value.map((order) => [order.remoteId, order] as const),
  )
  for (const order of remoteOrders) {
    if (
      hasRemoteOrderBaseline &&
      !knownRemoteOrderIds.has(order.remoteId) &&
      newOrderNotificationPlatforms.includes(order.platform)
    )
      pendingByRemoteId.set(order.remoteId, order)
    knownRemoteOrderIds.add(order.remoteId)
  }
  unopenedNewOrders.value = [...pendingByRemoteId.values()]
  persistNewOrderTracking()
}

function unregisterRemoteOrder(remoteId: string) {
  knownRemoteOrderIds.delete(remoteId)
  unopenedNewOrders.value = unopenedNewOrders.value.filter((order) => order.remoteId !== remoteId)
  remoteOrderVersions.delete(remoteId)
  persistNewOrderTracking()
}

function isUnopenedNewOrder(order: Order) {
  return (
    platformOptions.includes(order.platform) &&
    !(order.delivery.ttn ?? '').trim() &&
    !isCancelledOrReturned(order)
  )
}
const carrierOptions: Delivery['carrier'][] = [
  'Новая почта',
  'Укрпочта',
  'RozetkaDelivery',
  'Meest',
]
const statusOptions: Record<Platform, string[]> = {
  Пром: ['Новий', 'Прийнято', 'Виконано', 'Оплачено', 'Скасовано'],
  Эпицентр: [
    'Новий',
    'Підтверджено продавцем',
    'Підтверджено',
    'Відправлено',
    'Готово до видачі',
    'Завершено',
    'Закрито',
    'Скасовано',
    'Повернено',
    'Запит на повернення',
    'Скасовано продавцем',
  ],
  Каста: ['Новый', 'Принято', 'В дороге', 'Закрыт', 'Скасовано', 'Возврат'],
  'Р/С': ['Новый', 'В дороге', 'Закрыт', 'Возврат'],
  Сайт: ['Новый', 'В дороге', 'Закрыт', 'Возврат'],
}

function releaseOrderCache(confirmed: Order[]) {
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw || !confirmed.length) return
    const ids = new Set(confirmed.map(o => o.remoteId).filter(Boolean))
    const numbers = new Set(confirmed.map(o => String(o.orderNumber ?? o.id)))
    const legacy: Order[] = JSON.parse(raw)
    if (!Array.isArray(legacy)) return
    const unmatched = legacy.filter(o => o.remoteId ? !ids.has(o.remoteId) : !numbers.has(String(o.orderNumber ?? o.id)))
    if (!unmatched.length) window.localStorage.removeItem(storageKey)
    else if (unmatched.length < legacy.length) window.localStorage.setItem(storageKey, JSON.stringify(unmatched))
  } catch (error) {
    console.warn('Не удалось освободить кэш заказов', error)
  }
}

const storedOrders = supabase ? null : window.localStorage.getItem(storageKey)
const orders = ref<Order[]>(
  storedOrders
    ? (JSON.parse(storedOrders) as Order[]).map((order) => ({
        ...order,
        delivery: {
          ...order.delivery,
          recipient: order.delivery.recipient || order.customer,
          recipientPhone:
            order.platform === 'Пром'
              ? order.delivery.recipientPhone
              : order.delivery.recipientPhone || order.phone,
        },
      }))
    : supabase ? [] : demoOrders,
)

const todayKey = () => new Intl.DateTimeFormat('uk-UA').format(new Date())
const currentTime = () =>
  new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', hour12: false }).format(
    new Date(),
  )
const orderDraft = ref(createOrderDraft())
watch(
  () => [orderDraft.value.customer, orderDraft.value.phone] as const,
  ([customer, phone], [previousCustomer, previousPhone]) => {
    if (editingManualOrderId.value !== null) return
    const delivery = orderDraft.value.delivery
    if (!delivery.recipient || delivery.recipient === previousCustomer) delivery.recipient = customer
    if (!delivery.recipientPhone || delivery.recipientPhone === previousPhone)
      delivery.recipientPhone = phone
  },
  { flush: 'sync' },
)

watch(
  () => orderDraft.value,
  () => persistActiveManualOrderDraft(),
  { deep: true },
)

function repriceOrderDraft() {
  const rate = usdRateForOrderDate(orderDraft.value.date)
  if (rate <= 0) return
  for (const product of orderDraft.value.products) {
    if ((product.costUsd ?? 0) > 0) product.cost = Number(product.costUsd) * rate
  }
}

function startOfLocalDay(value: Date) {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate())
}

function inputDate(value: Date) {
  const year = value.getFullYear()
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function normalizeInputDate(value: string) {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return value
  const [, yearValue, monthValue, dayValue] = match
  const year = Number(yearValue)
  const month = Number(monthValue)
  const day = Number(dayValue)
  if (!year || month < 1 || month > 12 || day < 1) return value
  const lastDay = new Date(year, month, 0).getDate()
  if (day <= lastDay) return value
  return `${yearValue}-${monthValue}-${String(lastDay).padStart(2, '0')}`
}

function formatCustomDate(value: string) {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return ''
  return `${match[3]}.${match[2]}.${match[1]}`
}

function parseCustomDate(value: string) {
  const match = value.match(/^(\d{2})\.(\d{2})\.(\d{4})$/)
  if (!match) return null
  const [, dayValue, monthValue, yearValue] = match
  const day = Number(dayValue)
  const month = Number(monthValue)
  const year = Number(yearValue)
  if (!year || month < 1 || month > 12 || day < 1) return null
  const lastDay = new Date(year, month, 0).getDate()
  return `${yearValue}-${monthValue}-${String(Math.min(day, lastDay)).padStart(2, '0')}`
}

function handleCustomDateInput(field: CustomDateField, event: Event) {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  customDateDisplay[field] = target.value
}

function handleCustomDateBlur(field: CustomDateField) {
  const parts = customDateDisplay[field].match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/)
  if (parts) {
    const [, day = '', month = '', year = ''] = parts
    const parsed = parseCustomDate(`${day.padStart(2, '0')}.${month.padStart(2, '0')}.${year}`)
    if (parsed) customDateFields[field].value = parsed
  }
  customDateDisplay[field] = formatCustomDate(customDateFields[field].value)
}

function handleCustomDateFocus(event: FocusEvent) {
  const target = event.target
  if (target instanceof HTMLInputElement && /^\d{2}\.\d{2}\.\d{4}$/.test(target.value)) {
    target.setSelectionRange(0, 2)
  }
}

function handleCustomDateSegmentClick(event: MouseEvent) {
  const target = event.target
  if (!(target instanceof HTMLInputElement) || !/^\d{2}\.\d{2}\.\d{4}$/.test(target.value)) return
  const position = target.selectionStart
  if (position === null) return
  const [start, end] = position <= 2 ? [0, 2] : position <= 5 ? [3, 5] : [6, 10]
  target.setSelectionRange(start, end)
}

function handleCustomDateKeydown(field: CustomDateField, event: KeyboardEvent) {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  if (event.key === 'Enter') {
    event.preventDefault()
    handleCustomDateBlur(field)
    target.value = customDateDisplay[field]
    target.blur()
    return
  }
  if (
    (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  )
    return
  const position = target.selectionStart
  if (position === null) return
  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(target.value)) {
    const parts = target.value.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/)
    if (!parts) return
    const [, day = '', month = '', year = ''] = parts
    const padded = `${day.padStart(2, '0')}.${month.padStart(2, '0')}.${year}`
    target.value = padded
    customDateDisplay[field] = padded
  }
  const segment = position <= 2 ? 0 : position <= 5 ? 1 : 2
  const next = Math.max(0, Math.min(2, segment + (event.key === 'ArrowRight' ? 1 : -1)))
  const range = (
    [
      [0, 2],
      [3, 5],
      [6, 10],
    ] as const
  )[next]
  if (!range) return
  event.preventDefault()
  target.setSelectionRange(range[0], range[1])
}

function handleCustomDatePicker(field: CustomDateField) {
  customDatePickers[field].value?.showPicker()
}

function handleCustomDatePick(field: CustomDateField, event: Event) {
  const target = event.target
  if (!(target instanceof HTMLInputElement) || !target.value) return
  customDateFields[field].value = target.value
  customDateDisplay[field] = formatCustomDate(target.value)
}

function parseInputDate(value: string) {
  const normalized = normalizeInputDate(value)
  const [year, month, day] = normalized.split('-').map(Number)
  if (!year || !month || !day) return null
  return new Date(year, month - 1, day)
}

function parseOrderDate(value: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return parseInputDate(value)
  const [day, month, year] = value.split('.').map(Number)
  if (!year || !month || !day) return null
  return new Date(year, month - 1, day)
}

function displayOrderDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatCustomDate(value) : value
}

function shiftDateByMonths(value: Date, months: number) {
  const targetMonth = value.getMonth() + months
  const lastTargetDay = new Date(value.getFullYear(), targetMonth + 1, 0).getDate()
  return new Date(value.getFullYear(), targetMonth, Math.min(value.getDate(), lastTargetDay))
}

function formatShortDate(value: Date) {
  return new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' }).format(value)
}

function formatOrderMonth(month: string) {
  const date = parseInputDate(`${month}-01`)
  return date
    ? new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric' }).format(date)
    : month
}

const defaultOrderListDate = startOfLocalDay(new Date())
defaultOrderListDate.setDate(defaultOrderListDate.getDate() - 1)
orderListFrom.value = inputDate(defaultOrderListDate)
orderListTo.value = inputDate(defaultOrderListDate)
orderListDate.value = inputDate(defaultOrderListDate)
try {
  const savedDates = JSON.parse(window.localStorage.getItem(orderListDatesStorageKey) ?? '{}')
  if (savedDates && typeof savedDates === 'object') {
    if (typeof savedDates.from === 'string' && parseInputDate(savedDates.from)) orderListFrom.value = savedDates.from
    if (typeof savedDates.to === 'string' && parseInputDate(savedDates.to)) orderListTo.value = savedDates.to
  }
} catch {
  // Ignore damaged browser storage.
}
watch([orderListFrom, orderListTo, orderListDate], ([from, to, day]) => {
  savePreference(orderListDatesStorageKey, JSON.stringify({ from, to, day }))
})

for (const field of ['orderListFrom', 'orderListTo'] as const) {
  watch(
    customDateFields[field],
    (value) => {
      const normalized = normalizeInputDate(value)
      if (normalized !== value) {
        customDateFields[field].value = normalized
        return
      }
      customDateDisplay[field] = formatCustomDate(value)
    },
    { immediate: true },
  )
}

const getOrderAmount = (order: Order) =>
  order.products.reduce((sum, product) => sum + product.price * product.quantity, 0)
const getOrderPreviewImage = (order: Order) => order.products[0]?.imageUrl
const getProductAmount = (product: OrderProduct) => product.price * product.quantity
const hasAcceptedReturn = (order: Order) =>
  order.products.some((product) => (product.returnedQuantity ?? 0) > 0)
const isFullyAcceptedReturn = (order: Order) =>
  hasAcceptedReturn(order) && getNetOrderAmount(order) === 0
const getActualRevenue = (order: Order) => {
  const paymentAmount = order.paymentAmount ?? 0
  if (order.platform !== 'Каста' || !hasAcceptedReturn(order)) return paymentAmount
  const returnedAmount = getOrderAmount(order) - getNetOrderAmount(order)
  return Math.max(0, paymentAmount - returnedAmount)
}
const isEpicentrCancelledBeforeShipment = (order: Order) =>
  isPreShipmentEpicentrCancellation(order, displayOrderStatus(order.status))
const hasSeparatedPromInstallmentFee = (order: Order) =>
  order.platform === 'Пром' &&
  order.delivery.promInstallmentAccountingV2 === true &&
  order.delivery.isInstallmentPayment === true &&
  order.acquiring > 0
const getPlannedProfit = (order: Order) =>
  isFullyAcceptedReturn(order) || isEpicentrCancelledBeforeShipment(order)
    ? 0
    : getNetOrderAmount(order) * (hasSeparatedPromInstallmentFee(order) ? 1 : 0.983) -
      getNetOrderCost(order) -
      getNetRoyalty(order) -
      (hasSeparatedPromInstallmentFee(order) ? order.acquiring : 0) -
      order.shipping -
      (order.extraExpenses ?? 0)
// Обычно фактическая прибыль появляется после внесения оплаты. Полностью
// принятый возврат — исключение: его отрицательный результат уже состоялся,
// даже если итоговая сумма оплаты стала нулевой.
const isPaid = (order: Order) => (order.paymentAmount ?? 0) > 0
const hasActualFinancialResult = (order: Order) =>
  hasActualShipmentFinancialResult(order, displayOrderStatus(order.status))
const getActualProfit = (order: Order) =>
  getActualRevenue(order) -
  getNetOrderCost(order) -
  getNetRoyalty(order) -
  order.shipping -
  order.acquiring -
  (order.extraExpenses ?? 0)
function percentageChange(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10
}

function formatPercentageChange(current: number, previous: number): string {
  const percent = percentageChange(current, previous)
  if (percent === null) return '—'
  return `${percent > 0 ? '+' : ''}${new Intl.NumberFormat('uk-UA', {
    maximumFractionDigits: 1,
  }).format(percent)}%`
}

function percentageChangeClass(current: number, previous: number): string {
  const percent = percentageChange(current, previous)
  if (percent === null || percent === 0) return 'text-slate-500'
  return percent > 0 ? 'text-emerald-600' : 'text-rose-600'
}

const formatMoney = (value: number) => {
  const fractionDigits = Number.isInteger(value) ? 0 : 2
  return (
    new Intl.NumberFormat('uk-UA', {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(value) + ' ₴'
  )
}
const formatNumber = (value: number) => {
  const fractionDigits = Number.isInteger(value) ? 0 : 2
  return new Intl.NumberFormat('uk-UA', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(value)
}
const formatProfitPercent = (profit: number, amount: number) => {
  const value = amount === 0 ? 0 : (profit / amount) * 100
  return (
    new Intl.NumberFormat('uk-UA', {
      minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(value) + '%'
  )
}
const formatOrderNumber = (value: number | undefined) => {
  if (value === undefined) return ''
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace('.', ',')
}

function normalizePromRegistryOrderNumber(value: unknown) {
  return String(value ?? '').replace(/\D/g, '')
}

function normalizeRegistryKey(value: unknown, preserveLetters = registrySource.value === 'Kasta') {
  if (preserveLetters)
    return String(value ?? '')
      .replace(/\s/g, '')
      .toUpperCase()
  return normalizePromRegistryOrderNumber(value)
}

const registrySourceLabel = computed(() => registrySource.value ?? 'реестр')

function registryKeysForOrder(order: Order) {
  if (registryKeyType.value !== 'ttn') {
    const key = normalizeRegistryKey(order.displayNumber ?? order.id)
    return key ? [key] : []
  }
  return deliveryTtns(order.delivery)
    .map((ttn) => normalizeRegistryKey(ttn))
    .filter((key, index, keys) => Boolean(key) && keys.indexOf(key) === index)
}

function buildRegistryMatchIndex(entries: PromRegistryEntry[]) {
  const entriesByKey = new Map(entries.map((entry) => [entry.orderNumber, entry]))
  const orderIdsByEntryKey = new Map<string, Array<string | number>>()
  const matchingEntriesByOrderId = new Map<string | number, PromRegistryEntry[]>()

  for (const order of orders.value) {
    const matchingEntries = registryKeysForOrder(order)
      .map((key) => entriesByKey.get(key))
      .filter((entry): entry is PromRegistryEntry => Boolean(entry))
      .filter((entry, index, matches) => matches.indexOf(entry) === index)
    matchingEntriesByOrderId.set(order.id, matchingEntries)
    for (const entry of matchingEntries) {
      const orderIds = orderIdsByEntryKey.get(entry.orderNumber) ?? []
      if (!orderIds.includes(order.id)) orderIds.push(order.id)
      orderIdsByEntryKey.set(entry.orderNumber, orderIds)
    }
  }

  const entryByOrderId = new Map<string | number, PromRegistryEntry>()
  const matchedEntryKeys = new Set<string>()
  for (const order of orders.value) {
    const matchingEntries = matchingEntriesByOrderId.get(order.id) ?? []
    if (matchingEntries.length !== 1) continue
    const entry = matchingEntries[0]!
    if ((orderIdsByEntryKey.get(entry.orderNumber)?.length ?? 0) !== 1) continue
    entryByOrderId.set(order.id, entry)
    matchedEntryKeys.add(entry.orderNumber)
  }

  return { entryByOrderId, matchedEntryKeys }
}

function getRegistryPaymentAmount(order: Order, entry: PromRegistryEntry) {
  const expected = promRegistryExpectedFinancials.get(order.id)
  if (expected) return expected.paymentAmount
  return registrySource.value === 'Kasta' ? getOrderAmount(order) : entry.paymentAmount
}

function getRegistryAcquiring(order: Order, entry: PromRegistryEntry) {
  return promRegistryExpectedFinancials.get(order.id)?.acquiring ?? entry.acquiring
}

function parsePromRegistryAmount(value: unknown) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const normalized = String(value ?? '')
    .replace(/\s/g, '')
    .replace(',', '.')
    .replace(/[^\d.-]/g, '')
  const amount = Number(normalized)
  return Number.isFinite(amount) ? amount : 0
}

function normalizePromRegistryHeader(value: unknown) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('uk-UA')
}

function rowsFromPromRegistrySheet(sheet: XLSX.WorkSheet) {
  const rows: unknown[][] = []
  for (const [address, cell] of Object.entries(sheet)) {
    if (address.startsWith('!')) continue
    const position = XLSX.utils.decode_cell(address)
    const row = (rows[position.r] ??= [])
    row[position.c] = cell.v
  }
  return rows
}

function restorePromRegistryFinancials() {
  for (const order of orders.value) {
    const original = promRegistryOriginalFinancials.get(order.id)
    if (!original) continue
    order.paymentAmount = original.paymentAmount
    order.acquiring = original.acquiring
    order.acquiringPercent = original.acquiringPercent
  }
  promRegistryOriginalFinancials.clear()
  promRegistryExpectedFinancials.clear()
  promRegistryPendingOperationIds.clear()
  promRegistryNewFields.value = new Set()
  promRegistryMismatchedFields.value = new Set()
  promRegistryExistingFinancials.value = { complete: 0, partial: 0 }
}

function clearPromRegistry() {
  if (isPromRegistryDraft.value) restorePromRegistryFinancials()
  promRegistryExpectedFinancials.clear()
  promRegistryPendingOperationIds.clear()
  promRegistryEntries.value = []
  promRegistryFileName.value = ''
  promRegistryError.value = ''
  isPromRegistryDraft.value = false
  registrySource.value = null
  registryKeyType.value = 'orderNumber'
  promRegistryImportIdentifiers.value = []
  expandedRegistryOrderIds.value = []
  expandedOrderId.value = null
  registryDraftNavigation.value = null
  resetPromRegistryFilePicker()
}

function saveRegistryDraftNavigation() {
  if (!isPromRegistryDraft.value || !registrySource.value) return
  const draft: RegistryDraftNavigation = {
    entries: promRegistryEntries.value,
    fileName: promRegistryFileName.value,
    source: registrySource.value,
    keyType: registryKeyType.value,
    importIdentifiers: promRegistryImportIdentifiers.value,
  }
  registryDraftNavigation.value = JSON.stringify(draft)
}

function restoreRegistryDraftNavigation() {
  const rawDraft = registryDraftNavigation.value
  if (!rawDraft) return
  try {
    const draft = JSON.parse(rawDraft) as Partial<RegistryDraftNavigation>
    if (!Array.isArray(draft.entries) || !draft.entries.length || !draft.source || !draft.keyType)
      return
    promRegistryEntries.value = draft.entries
    promRegistryFileName.value = draft.fileName ?? 'реестр'
    registrySource.value = draft.source
    registryKeyType.value = draft.keyType
    promRegistryImportIdentifiers.value = Array.isArray(draft.importIdentifiers)
      ? draft.importIdentifiers
      : []
    isPromRegistryDraft.value = true
    applyPromRegistryPreview(draft.entries)
  } catch {
    registryDraftNavigation.value = null
  }
}

function applyPromRegistryPreview(entries: PromRegistryEntry[]) {
  restorePromRegistryFinancials()
  const matchIndex = buildRegistryMatchIndex(entries)
  const newFields = new Set<string>()
  const mismatchedFields = new Set<string>()
  let complete = 0
  let partial = 0
  for (const order of orders.value) {
    const entry = matchIndex.entryByOrderId.get(order.id)
    if (!entry) continue
    const financialEditKeys = [
      `${order.id}-payment-amount`,
      `${order.id}-acquiring-percent`,
      `${order.id}-acquiring`,
    ]
    for (const key of financialEditKeys) delete editingOrderValue.value[key]
    if (editingOrderCell.value && financialEditKeys.includes(editingOrderCell.value)) {
      editingOrderCell.value = null
    }
    promRegistryOriginalFinancials.set(order.id, {
      paymentAmount: order.paymentAmount ?? 0,
      acquiring: order.acquiring,
      acquiringPercent: order.acquiringPercent,
    })
    const hasPayment = (order.paymentAmount ?? 0) > 0
    const hasAcquiring = order.acquiring > 0
    if (hasPayment && (!entry.hasAcquiring || hasAcquiring)) complete += 1
    else if (hasPayment || hasAcquiring) partial += 1

    if (registrySource.value === 'RozetkaPay' && entry.operations?.length) {
      const processedOperationIds = new Set(order.delivery.rozetkaPayOperationIds ?? [])
      const pendingOperationIds: string[] = []
      const operations = entry.operations.filter(
        (operation) => !operation.id || !processedOperationIds.has(operation.id),
      )
      const regularOperations = operations.filter((operation) => !operation.isReversal)
      const reversalOperations = operations.filter((operation) => operation.isReversal)
      let paymentAmount = order.paymentAmount ?? 0
      let acquiring = order.acquiring
      let canApplyReversals = true

      if (regularOperations.length) {
        const registryPaymentAmount = regularOperations.reduce(
          (total, operation) => total + operation.paymentAmount,
          0,
        )
        const registryAcquiring = regularOperations.reduce(
          (total, operation) => total + operation.acquiring,
          0,
        )
        let regularOperationsMatch = true
        if (!hasPayment && registryPaymentAmount > 0) {
          paymentAmount = registryPaymentAmount
          newFields.add(`${order.id}-paymentAmount`)
        } else if (hasPayment && Math.abs(paymentAmount - registryPaymentAmount) > 0.01) {
          mismatchedFields.add(`${order.id}-paymentAmount`)
          regularOperationsMatch = false
          canApplyReversals = false
        }
        if (entry.hasAcquiring && !hasAcquiring && registryAcquiring > 0) {
          acquiring = registryAcquiring
          newFields.add(`${order.id}-acquiring`)
        } else if (
          entry.hasAcquiring &&
          hasAcquiring &&
          Math.abs(acquiring - registryAcquiring) > 0.01
        ) {
          mismatchedFields.add(`${order.id}-acquiring`)
          regularOperationsMatch = false
          canApplyReversals = false
        }
        if (regularOperationsMatch) {
          pendingOperationIds.push(
            ...regularOperations.map((operation) => operation.id).filter(Boolean),
          )
        }
      }

      for (const operation of canApplyReversals ? reversalOperations : []) {
        const nextPaymentAmount = paymentAmount + operation.paymentAmount
        const nextAcquiring = acquiring + operation.acquiring
        const paymentUnderflow = nextPaymentAmount < -0.01
        const acquiringUnderflow = entry.hasAcquiring && nextAcquiring < -0.01
        if (paymentUnderflow) mismatchedFields.add(`${order.id}-paymentAmount`)
        if (acquiringUnderflow) mismatchedFields.add(`${order.id}-acquiring`)
        if (paymentUnderflow || acquiringUnderflow) continue
        paymentAmount = Math.max(0, nextPaymentAmount)
        acquiring = Math.max(0, nextAcquiring)
        newFields.add(`${order.id}-paymentAmount`)
        if (entry.hasAcquiring) newFields.add(`${order.id}-acquiring`)
        if (operation.id) pendingOperationIds.push(operation.id)
      }

      order.paymentAmount = paymentAmount
      order.acquiring = acquiring
      if (entry.hasAcquiring) {
        const amount = getOrderAmount(order)
        order.acquiringPercent = amount === 0 ? 0 : (acquiring / amount) * 100
      }
      promRegistryExpectedFinancials.set(order.id, { paymentAmount, acquiring })
      if (pendingOperationIds.length) {
        promRegistryPendingOperationIds.set(order.id, [...new Set(pendingOperationIds)])
      }
      continue
    }

    const registryPaymentAmount = getRegistryPaymentAmount(order, entry)
    if (!hasPayment && registryPaymentAmount > 0) {
      order.paymentAmount = registryPaymentAmount
      newFields.add(`${order.id}-paymentAmount`)
    }
    if (hasPayment && Math.abs((order.paymentAmount ?? 0) - registryPaymentAmount) > 0.01) {
      mismatchedFields.add(`${order.id}-paymentAmount`)
    }
    if (entry.hasAcquiring && !hasAcquiring && entry.acquiring > 0) {
      order.acquiring = entry.acquiring
      const amount = getOrderAmount(order)
      order.acquiringPercent = amount === 0 ? 0 : (entry.acquiring / amount) * 100
      newFields.add(`${order.id}-acquiring`)
    }
    if (entry.hasAcquiring && hasAcquiring && Math.abs(order.acquiring - entry.acquiring) > 0.01) {
      mismatchedFields.add(`${order.id}-acquiring`)
    }
  }
  promRegistryNewFields.value = newFields
  promRegistryMismatchedFields.value = mismatchedFields
  promRegistryExistingFinancials.value = { complete, partial }
  expandedRegistryOrderIds.value = orders.value
    .filter((order) => matchIndex.entryByOrderId.has(order.id))
    .map((order) => order.id)
}

function isPromRegistryNewField(order: Order, field: 'paymentAmount' | 'acquiring') {
  return isPromRegistryDraft.value && promRegistryNewFields.value.has(`${order.id}-${field}`)
}

function isPromRegistryFieldMismatch(order: Order, field: 'paymentAmount' | 'acquiring') {
  if (!isPromRegistryDraft.value) return false
  if (promRegistryMismatchedFields.value.has(`${order.id}-${field}`)) return true
  const entry = promRegistryMatchIndex.value.entryByOrderId.get(order.id)
  if (!entry) return false
  if (field === 'acquiring' && !entry.hasAcquiring) return false
  const actual = field === 'paymentAmount' ? (order.paymentAmount ?? 0) : order.acquiring
  const expected =
    field === 'paymentAmount'
      ? getRegistryPaymentAmount(order, entry)
      : getRegistryAcquiring(order, entry)
  return Math.abs(actual - expected) > 0.01
}

function promRegistryFieldClass(order: Order, field: 'paymentAmount' | 'acquiring') {
  if (isPromRegistryFieldMismatch(order, field)) {
    return 'border-amber-400 bg-amber-100 text-amber-950'
  }
  const entry = promRegistryMatchIndex.value.entryByOrderId.get(order.id)
  const actual = field === 'paymentAmount' ? (order.paymentAmount ?? 0) : order.acquiring
  const expected =
    field === 'paymentAmount' && entry
      ? getRegistryPaymentAmount(order, entry)
      : entry
        ? getRegistryAcquiring(order, entry)
        : 0
  if (
    isPromRegistryDraft.value &&
    isPromRegistryNewField(order, field) &&
    Math.abs(actual - expected) <= 0.01
  ) {
    return 'border-violet-300 bg-violet-100 text-violet-950'
  }
  return 'border-slate-200 text-slate-900'
}

async function handlePromRegistryFile(file: File) {
  if (isGuest.value) return
  promRegistryError.value = ''
  try {
    const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' })
    const firstSheetName = workbook.SheetNames[0]
    const sheet = firstSheetName ? workbook.Sheets[firstSheetName] : undefined
    if (!sheet) throw new Error('В файле нет листа с реестром.')
    const rows = rowsFromPromRegistrySheet(sheet)
    const headerIndex = rows.findIndex((row) =>
      row?.some((cell) => {
        const headerName = normalizePromRegistryHeader(cell)
        return (
          headerName === '№ замовлення' ||
          headerName === '№ ен нп' ||
          headerName === 'замовлення' ||
          headerName === 'шкі' ||
          headerName === 'номер посилки'
        )
      }),
    )
    const header = rows[headerIndex]
    if (!header) throw new Error('Не найдена строка заголовков реестра.')
    const isNovaPay = header.some((cell) => normalizePromRegistryHeader(cell) === '№ ен нп')
    const isKasta = header.some((cell) => normalizePromRegistryHeader(cell) === 'замовлення')
    const isKastaFactoring =
      isKasta &&
      header.some(
        (cell) => normalizePromRegistryHeader(cell) === 'комісія за факторинг (довідково)',
      )
    const isUkrposhta = header.some((cell) => normalizePromRegistryHeader(cell) === 'шкі')
    const isMeest = header.some((cell) => normalizePromRegistryHeader(cell) === 'номер посилки')
    const source: RegistrySource = isNovaPay
      ? 'NovaPay'
      : isKasta
        ? 'Kasta'
        : isUkrposhta
          ? 'Укрпочта'
          : isMeest
            ? 'Meest Express'
            : 'RozetkaPay'
    const keyType: RegistryKeyType = isNovaPay || isUkrposhta || isMeest ? 'ttn' : 'orderNumber'
    const keyColumn = header.findIndex((cell) =>
      isNovaPay
        ? normalizePromRegistryHeader(cell) === '№ ен нп'
        : isKasta
          ? normalizePromRegistryHeader(cell) === 'замовлення'
          : isUkrposhta
            ? normalizePromRegistryHeader(cell) === 'шкі'
            : isMeest
              ? normalizePromRegistryHeader(cell) === 'номер посилки'
              : normalizePromRegistryHeader(cell) === '№ замовлення',
    )
    const paymentColumn = isKasta
      ? -1
      : header.findIndex((cell) =>
          isNovaPay
            ? ['сума прийнятих коштів', 'сума принятих коштів'].includes(
                normalizePromRegistryHeader(cell),
              )
            : isUkrposhta
              ? normalizePromRegistryHeader(cell) === 'сума, грн.'
              : isMeest
                ? normalizePromRegistryHeader(cell) === 'cod оплачено'
                : normalizePromRegistryHeader(cell) === 'сума платежу',
        )
    const acquiringColumn =
      isUkrposhta || isMeest
        ? -1
        : header.findIndex((cell) =>
            isNovaPay
              ? normalizePromRegistryHeader(cell) === 'сума утриманої винагороди'
              : isKasta
                ? normalizePromRegistryHeader(cell) ===
                  (isKastaFactoring ? 'комісія за факторинг (довідково)' : 'комісія')
                : normalizePromRegistryHeader(cell) === 'сума комісії з отримувача',
          )
    const operationIdColumn =
      source === 'RozetkaPay'
        ? header.findIndex(
            (cell) =>
              normalizePromRegistryHeader(cell) === 'унікальний номер фінансової операції fc id',
          )
        : -1
    const paymentTypeColumn =
      source === 'RozetkaPay'
        ? header.findIndex((cell) => normalizePromRegistryHeader(cell) === 'тип оплати')
        : -1
    if (
      keyColumn < 0 ||
      (!isUkrposhta && !isMeest && acquiringColumn < 0) ||
      (!isKasta && paymentColumn < 0)
    ) {
      throw new Error(`В реестре ${source} не найдены нужные колонки.`)
    }
    const entriesByOrder = new Map<string, PromRegistryEntry>()
    for (const row of rows.slice(headerIndex + 1)) {
      if (!row) continue
      const orderNumber = normalizeRegistryKey(row[keyColumn], isKasta)
      if (!orderNumber) continue
      if ((isNovaPay || isUkrposhta || isMeest) && orderNumber.length < 10) continue
      const entry = entriesByOrder.get(orderNumber) ?? {
        orderNumber,
        paymentAmount: 0,
        acquiring: 0,
        hasAcquiring: !isUkrposhta && !isMeest,
        operations: source === 'RozetkaPay' ? [] : undefined,
      }
      const paymentAmount = isKasta ? 0 : parsePromRegistryAmount(row[paymentColumn])
      if (!isKasta) entry.paymentAmount += paymentAmount
      if (!isUkrposhta && !isMeest) {
        const rawAcquiring = parsePromRegistryAmount(row[acquiringColumn])
        if (source === 'RozetkaPay') {
          const acquiring = -rawAcquiring
          const paymentType =
            paymentTypeColumn >= 0
              ? String(row[paymentTypeColumn] ?? '')
                  .trim()
                  .toLocaleLowerCase('uk-UA')
              : ''
          const isReversal =
            paymentAmount < 0 || rawAcquiring > 0 || /повер|refund|return/.test(paymentType)
          const operationId =
            operationIdColumn >= 0 ? String(row[operationIdColumn] ?? '').trim() : ''
          if (isReversal && !operationId) {
            throw new Error(
              `Для возврата RozetkaPay по заказу ${orderNumber} не найден FC ID. Без него сторнирование нельзя безопасно применить повторно.`,
            )
          }
          entry.acquiring += acquiring
          entry.operations?.push({
            id: operationId,
            paymentAmount,
            acquiring,
            isReversal,
          })
        } else {
          entry.acquiring += Math.abs(rawAcquiring)
        }
      }
      entriesByOrder.set(orderNumber, entry)
    }
    const entries = [...entriesByOrder.values()]
    if (!entries.length) throw new Error('В реестре не найдены строки платежей.')
    const importIdentifiers = registryImportIdentifiers(
      `${file.name}\n${rows.flat().map(String).join('\n')}`,
      source === 'NovaPay' ? 'novapay' : 'monobank',
      entries.map((entry) => entry.orderNumber),
      keyType === 'ttn' ? 'ТТН' : 'Заказ',
    )
    clearPromRegistry()
    promRegistryEntries.value = entries
    promRegistryFileName.value = file.name
    registrySource.value = source
    registryKeyType.value = keyType
    promRegistryImportIdentifiers.value = importIdentifiers
    isPromRegistryDraft.value = true
    searchQuery.value = ''
    platformFilter.value = 'all'
    isShowingCancellations.value = false
    isShowingReturns.value = false
    isShowingUnshipped.value = false
    isShowingUnpaidOnly.value = false
    isShowingNotInExcel.value = false
    await persistenceQueue
    await reconcileRemoteOrders(true)
    applyPromRegistryPreview(entries)
    saveRegistryDraftNavigation()
  } catch (error) {
    promRegistryError.value =
      error instanceof Error ? error.message : 'Не удалось прочитать реестр.'
  }
}

watch(promRegistryFiles, (files) => {
  const file = files?.[0]
  if (file) void handlePromRegistryFile(file)
})

async function confirmPromRegistryDistribution() {
  if (!supabase || isGuest.value || !isPromRegistryDraft.value || isApplyingPromRegistry.value)
    return
  const matchedOrders = promRegistryOrders.value
  if (!matchedOrders.length) {
    promRegistryError.value = 'В CRM не найдены заказы из этого реестра.'
    return
  }
  if (matchedOrders.some((order) => !order.remoteId)) {
    promRegistryError.value = 'Не у всех заказов реестра есть ID в общей CRM.'
    return
  }
  if (
    !window.confirm(
      `Разнести оплаты и эквайринг из реестра ${registrySourceLabel.value} по ${matchedOrders.length} заказам? Это запишет значения в общую CRM.`,
    )
  )
    return
  isApplyingPromRegistry.value = true
  try {
    const updates = matchedOrders.map((order) => {
      const orderId = order.remoteId
      if (!orderId) throw new Error('У заказа реестра нет ID в общей CRM.')
      return {
        orderId,
        paymentAmount: order.paymentAmount ?? 0,
        acquiring: order.acquiring,
        acquiringPercent: order.acquiringPercent ?? null,
        operationIds: promRegistryPendingOperationIds.get(order.id) ?? [],
      }
    })
    const { data: updatedCount, error } = await supabase.rpc('apply_crm_registry_financials', {
      p_updates: updates,
    })
    if (error) throw error
    if (Number(updatedCount) !== matchedOrders.length) {
      throw new Error('Не все заказы реестра были обновлены.')
    }

    const remoteIds = updates.map((update) => update.orderId)
    const appliedImportIdentifiers = [
      ...promRegistryImportIdentifiers.value,
      ...(registrySource.value !== 'NovaPay' && unmatchedPromRegistryEntries.value.length === 0
        ? registryAmountIdentifiers(promRegistryTotals.value.paymentAmount, promRegistryNetTotal.value)
        : []),
    ]
    const { error: identifierError } = appliedImportIdentifiers.length
      ? await supabase.from('crm_registry_import_identifiers').upsert(
          appliedImportIdentifiers.map((identifier) => ({
            bank: identifier.bank,
            identifier: identifier.identifier,
            identifier_type: identifier.identifierType,
            label: identifier.label,
            source: registrySource.value ?? 'реестр',
          })),
          { onConflict: 'bank,identifier', ignoreDuplicates: true },
        )
      : { error: null }
    isPromRegistryDraft.value = false
    promRegistryOriginalFinancials.clear()
    promRegistryNewFields.value = new Set()
    promRegistryMismatchedFields.value = new Set()
    promRegistryExistingFinancials.value = { complete: 0, partial: 0 }
    clearPromRegistry()
    await nextTick()
    scrollOrdersToTop()
    await refreshRemoteOrders(remoteIds)
    if (identifierError) {
      showSyncError('Оплаты разнесены, но отметки проведённого реестра не сохранены.')
    } else showSyncMessage(`Разнесено оплат: ${matchedOrders.length}.`)
  } catch (error) {
    promRegistryError.value =
      error instanceof Error ? error.message : 'Не удалось сохранить разнесение.'
  } finally {
    isApplyingPromRegistry.value = false
  }
}

function isCancelledOrReturned(order: Order) {
  return /скас|отмен|cancel|повер|возврат|return|refund/.test(
    displayOrderStatus(order.status).toLowerCase(),
  )
}

const reportOrders = computed(() =>
  orders.value.filter((order) => {
    if (!order.delivery.ttn.trim()) return false
    return includeInTurnoverReport(order, displayOrderStatus(order.status))
  }),
)
const unpaidShipmentAccountingStart = new Date(2026, 7, 1)
function isUnpaidShipmentOrder(order: Order) {
  const orderDate = parseOrderDate(order.date)
  return (
    orderDate !== null &&
    orderDate >= unpaidShipmentAccountingStart &&
    includeInUnpaidShipment(order, displayOrderStatus(order.status), isPaid(order))
  )
}
const unpaidShipmentOrders = computed(() => orders.value.filter(isUnpaidShipmentOrder))
const availableFullMonths = computed(() => {
  const currentMonth = inputDate(new Date()).slice(0, 7)
  return [
    ...new Set(
      orders.value.flatMap((order) => {
        const date = parseOrderDate(order.date)
        return date ? [inputDate(date).slice(0, 7)] : []
      }),
    ),
  ]
    .filter((month) => month < currentMonth)
    .sort()
    .reverse()
})
const unpaidShipmentAmount = computed(() =>
  unpaidShipmentOrders.value.reduce((total, order) => total + getNetOrderAmount(order), 0),
)
const unpaidShipmentPlannedProfit = computed(() =>
  unpaidShipmentOrders.value.reduce((total, order) => total + getPlannedProfit(order), 0),
)
const printRegistryOrders = computed(() => {
  if (printRegistryMode.value === 'history')
    return orders.value.filter((order) => Boolean(order.delivery.printedAt))
  const orderIds = new Set(printRegistryOrderIds.value.map(String))
  return orders.value.filter((order) => orderIds.has(String(order.id))).reverse()
})
const ordersForToday = computed(() =>
  reportOrders.value.filter((order) => order.date === todayKey()),
)
const orderListRange = computed(() => {
  const today = startOfLocalDay(new Date())
  if (orderListPeriod.value === 'day') {
    const selectedDate = parseInputDate(orderListDate.value) ?? today
    return { from: selectedDate, to: selectedDate }
  }
  if (orderListPeriod.value === 'week') {
    const from = new Date(today)
    from.setDate(today.getDate() - ((today.getDay() + 6) % 7))
    return { from, to: today }
  }
  if (orderListPeriod.value === 'decade') {
    const startDay = today.getDate() <= 10 ? 1 : today.getDate() <= 20 ? 11 : 21
    return { from: new Date(today.getFullYear(), today.getMonth(), startDay), to: today }
  }
  if (orderListPeriod.value === 'last30') {
    const from = new Date(today)
    from.setDate(today.getDate() - 29)
    return { from, to: today }
  }
  if (orderListPeriod.value.startsWith('month:')) {
    const first = parseInputDate(`${orderListPeriod.value.slice(6)}-01`) ?? today
    return { from: first, to: new Date(first.getFullYear(), first.getMonth() + 1, 0) }
  }
  if (orderListPeriod.value === 'custom') {
    const first = parseInputDate(orderListFrom.value) ?? today
    const second = parseInputDate(orderListTo.value) ?? first
    return first <= second ? { from: first, to: second } : { from: second, to: first }
  }
  return {
    from: new Date(today.getFullYear(), today.getMonth(), 1),
    to: today,
  }
})
const previousOrderListRange = computed(() => {
  const { from, to } = orderListRange.value
  if (
    orderListPeriod.value.startsWith('month:') ||
    (orderListPeriod.value === 'custom' &&
      from.getDate() === 1 &&
      from.getFullYear() === to.getFullYear() &&
      from.getMonth() === to.getMonth() &&
      to.getDate() === new Date(to.getFullYear(), to.getMonth() + 1, 0).getDate())
  ) {
    return {
      from: new Date(from.getFullYear(), from.getMonth() - 1, 1),
      to: new Date(from.getFullYear(), from.getMonth(), 0),
    }
  }
  return {
    from: shiftDateByMonths(from, -1),
    to: shiftDateByMonths(to, -1),
  }
})
const ordersForPlatformSummary = computed(() => {
  const { from, to } = orderListRange.value
  return reportOrders.value.filter((order) => {
    const date = parseOrderDate(order.date)
    return date !== null && date >= from && date <= to
  })
})
const previousPlatformSummaryRangeLabel = computed(
  () =>
    `${formatShortDate(previousOrderListRange.value.from)}–${formatShortDate(previousOrderListRange.value.to)}`,
)
const ordersForPreviousPlatformSummary = computed(() => {
  const { from, to } = previousOrderListRange.value
  return reportOrders.value.filter((order) => {
    const date = parseOrderDate(order.date)
    return date !== null && date >= from && date <= to
  })
})
const ordersForSelectedPeriod = computed(() => {
  const { from, to } = orderListRange.value
  return reportOrders.value.filter((order) => {
    const date = parseOrderDate(order.date)
    return date !== null && date >= from && date <= to
  })
})
function shiftOrderListDate(days: number) {
  const fallback = startOfLocalDay(new Date())
  fallback.setDate(fallback.getDate() - 1)
  const selectedDate = parseInputDate(orderListDate.value) ?? fallback
  const shiftedDate = new Date(selectedDate)
  shiftedDate.setDate(shiftedDate.getDate() + days)
  orderListDate.value = inputDate(shiftedDate)
}

function showTodayInOrderList() {
  orderListDate.value = inputDate(startOfLocalDay(new Date()))
}
const previousOrderListRangeLabel = computed(
  () =>
    `${formatShortDate(previousOrderListRange.value.from)}–${formatShortDate(previousOrderListRange.value.to)}`,
)
const orderListPeriodLabel = computed(() => {
  if (orderListPeriod.value === 'day') {
    return new Intl.DateTimeFormat('ru-RU').format(orderListRange.value.from)
  }
  if (orderListPeriod.value.startsWith('month:')) {
    return formatOrderMonth(orderListPeriod.value.slice(6))
  }
  if (
    orderListPeriod.value === 'week' ||
    orderListPeriod.value === 'decade' ||
    orderListPeriod.value === 'month' ||
    orderListPeriod.value === 'last30'
  ) {
    return {
      week: 'Неделя',
      decade: 'Декада',
      month: 'Месяц',
      last30: 'Последние 30 дней',
    }[orderListPeriod.value]
  }

  const { from, to } = orderListRange.value
  const formatter = new Intl.DateTimeFormat('ru-RU')
  if (from.getTime() === to.getTime()) return formatter.format(from)
  return `${formatter.format(from)}–${formatter.format(to)}`
})
const promRegistryMatchIndex = computed(() => buildRegistryMatchIndex(promRegistryEntries.value))
const promRegistryMismatchCount = computed(() =>
  orders.value.reduce(
    (count, order) =>
      count +
      Number(isPromRegistryFieldMismatch(order, 'paymentAmount')) +
      Number(isPromRegistryFieldMismatch(order, 'acquiring')),
    0,
  ),
)
const isPromRegistryView = computed(() => promRegistryEntries.value.length > 0)
const promDeliveredConfirmationOrders = computed(() =>
  orders.value.filter((order) => {
    if (order.platform !== 'Пром' || !order.externalId) return false
    if (order.promCompletionDismissedAt || isOrderFullyReturned(order)) return false
    if (order.delivery.trackingNormalizedStatus?.trim().toLowerCase() !== 'delivered') return false
    const status = displayOrderStatus(order.status).toLowerCase()
    return !/виконан|выполн|completed|delivered|скас|отмен|cancel|повер|возврат|return|refund/.test(
      status,
    )
  }),
)
const selectedPromDeliveredOrders = computed(() =>
  promDeliveredConfirmationOrders.value.filter((order) =>
    selectedPromDeliveredOrderIds.value.has(String(order.id)),
  ),
)
const selectedPromDeliveredOrdersCount = computed(() => selectedPromDeliveredOrders.value.length)
const promRegistryOrders = computed(() =>
  orders.value.filter((order) => promRegistryMatchIndex.value.entryByOrderId.has(order.id)),
)
const unmatchedPromRegistryEntries = computed(() =>
  promRegistryEntries.value.filter(
    (entry) => !promRegistryMatchIndex.value.matchedEntryKeys.has(entry.orderNumber),
  ),
)
const unmatchedPromRegistryOrderNumbers = computed(() =>
  unmatchedPromRegistryEntries.value.map((entry) => entry.orderNumber).join(', '),
)
const promRegistryTotals = computed(() => ({
  paymentAmount:
    registrySource.value === 'Kasta'
      ? promRegistryOrders.value.reduce((total, order) => total + getOrderAmount(order), 0)
      : promRegistryEntries.value.reduce((total, entry) => total + entry.paymentAmount, 0),
  acquiring: promRegistryEntries.value.reduce((total, entry) => total + entry.acquiring, 0),
}))
const promRegistryNetTotal = computed(
  () => promRegistryTotals.value.paymentAmount - promRegistryTotals.value.acquiring,
)
const orderSearchCache = new WeakMap<Order, ComputedRef<{ text: string; ttns: string[] }>>()
function searchableOrder(order: Order) {
  let cached = orderSearchCache.get(order)
  if (!cached) {
    cached = computed(() => ({
      text: [
        JSON.stringify(order),
        displayPaymentMethod(order.delivery.paymentMethod),
        orderHeaderPaymentLabel(order),
        orderPaymentState(order) === 'paid' ? 'Оплачено' : '',
        orderPaymentState(order) === 'error' ? 'Ошибка оплаты' : '',
      ].join(' ').toLowerCase(),
      ttns: deliveryTtns(order.delivery).map((ttn) => ttn.replace(/\D/g, '')),
    }))
    orderSearchCache.set(order, cached)
  }
  return cached.value
}
const matchingOrders = computed(() => {
  const search = debouncedSearchQuery.value.trim().toLowerCase()
  const ttnSearch = search.replace(/\D/g, '')
  const isTtnSearch = /^[\d\s-]+$/.test(search)
  const { from, to } = orderListRange.value
  return orders.value.filter((order) => {
    if (search) {
      const indexed = searchableOrder(order)
      const matchesSearch = indexed.text.includes(search) ||
        (isTtnSearch && ttnSearch.length >= 4 && indexed.ttns.some((ttn) => ttn.includes(ttnSearch)))
      if (!matchesSearch) return false
      if (!isShowingUnshipped.value) return true
    }

    const lifecycleState = getOrderLifecycleState(order, displayOrderStatus(order.status))
    const matchesPlatform =
      isShowingCancellations.value ||
      isShowingReturns.value ||
      isShowingUnshipped.value ||
      platformFilter.value === 'all' ||
      orderBusinessPlatform(order) === platformFilter.value
    const matchesOrderState = isShowingNotInExcel.value
      ? isOrderVisibleInMainList(lifecycleState)
      : isPromRegistryView.value
        ? true
        : isShowingCancellations.value
          ? lifecycleState === 'cancelled_before_shipment'
          : isShowingReturns.value
            ? !isEpicentrCancelledBeforeShipment(order) &&
              (order.delivery.trackingReturnInProgress === true ||
                isReturnArrivedDelivery(order.delivery) ||
                isReturnLifecycleState(lifecycleState))
            : isShowingUnshipped.value
              ? orderStatusTone(order) === 'blue'
              : isOrderVisibleInMainList(lifecycleState)
    const orderDate = parseOrderDate(order.date)
    const matchesPeriod =
      isPromRegistryView.value ||
      isShowingUnpaidOnly.value ||
      isShowingNotInExcel.value ||
      isShowingCancellations.value ||
      isShowingReturns.value ||
      isShowingUnshipped.value ||
      (orderDate !== null && orderDate >= from && orderDate <= to)
    return (
      matchesPlatform &&
      matchesOrderState &&
      matchesPeriod &&
      (!isPromRegistryView.value || promRegistryOrders.value.includes(order))
    )
  })
})
const unpaidOrdersCount = computed(() => orders.value.filter(isUnpaidShipmentOrder).length)
const unshippedOrdersCount = computed(() =>
  orders.value.filter((order) => orderStatusTone(order) === 'blue').length,
)
const isOrderNotInExcel = (order: Order) =>
  !isSpreadsheetOrderCopied(order) &&
  isOrderVisibleInMainList(getOrderLifecycleState(order, displayOrderStatus(order.status)))
const notInExcelOrdersCount = computed(() => orders.value.filter(isOrderNotInExcel).length)
const visibleOrders = computed(() => {
  if (searchQuery.value.trim()) return matchingOrders.value
  if (isShowingNotInExcel.value) return matchingOrders.value.filter(isOrderNotInExcel)
  if (isShowingUnpaidOnly.value) return matchingOrders.value.filter(isUnpaidShipmentOrder)
  return matchingOrders.value
})
const isSearchPending = computed(() =>
  Boolean(searchQuery.value.trim()) &&
  searchQuery.value.trim().toLowerCase() !== debouncedSearchQuery.value.trim().toLowerCase(),
)
const displayedOrders = computed(() =>
  isSearchPending.value
    ? []
    : searchQuery.value.trim()
      ? visibleOrders.value.slice(0, searchLimit.value)
      : visibleOrders.value,
)

function isOpenForPrintRegistry(order: Order) {
  const status = displayOrderStatus(order.status).toLowerCase()
  return (
    !isCancelledOrReturned(order) &&
    !/заверш|закрит|закрыт|виконан|выполнен|completed|finished|closed|delivered/.test(status)
  )
}

function isOrderUnprinted(order: Order) {
  return (
    Boolean(order.delivery.ttn.trim()) && !order.delivery.printedAt && isOpenForPrintRegistry(order)
  )
}

function eligiblePrintRegistryOrders() {
  return orders.value.filter(
    (order) =>
      !order.delivery.printedAt &&
      isOpenForPrintRegistry(order) &&
      Boolean(order.delivery.ttn.trim()),
  )
}

function missingPrintRegistryTtnOrders() {
  return orders.value.filter(
    (order) =>
      !order.delivery.printedAt &&
      isOpenForPrintRegistry(order) &&
      !order.delivery.ttn.trim() &&
      Boolean(order.externalId) &&
      ['Пром', 'Эпицентр', 'Каста'].includes(order.platform),
  )
}

const missingPrintRegistryTtnCount = computed(() => missingPrintRegistryTtnOrders().length)
const hasNewPrintRegistryOrders = computed(() => {
  const ids = new Set(printRegistryOrderIds.value.map(String))
  return eligiblePrintRegistryOrders().some((order) => !ids.has(String(order.id)))
})

function openPrintRegistry() {
  if (!supabase || isGuest.value || printRegistryMode.value !== null) return
  const generation = ++printRegistryGeneration
  printRegistryOrderIds.value = eligiblePrintRegistryOrders().map((order) => order.id)
  registryTtnMessage.value = ''
  registryTtnProgress.value = { checked: 0, total: 0 }
  printRegistryMode.value = 'draft'
  void refreshPrintRegistry(false, generation)
}

function currentPrintRegistry(generation: number) {
  return generation === printRegistryGeneration && printRegistryMode.value === 'draft'
}

function cacheDemoOrders() {
  if (supabase) return
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(orders.value))
  } catch (error) {
    console.warn('Не удалось обновить локальную копию реестра печати', error)
  }
}

async function refreshPrintRegistry(includeNew: boolean, generation = printRegistryGeneration) {
  if (
    !supabase ||
    isGuest.value ||
    isPreparingPrintRegistry.value ||
    isCheckingRegistryTtn.value ||
    isUpdatingPrintRegistry.value ||
    !currentPrintRegistry(generation)
  )
    return
  isPreparingPrintRegistry.value = true
  try {
    if (!(await waitForPendingSaves()) || !currentPrintRegistry(generation)) return
    const ids = new Set(printRegistryOrderIds.value.map(String))
    const selected = eligiblePrintRegistryOrders().filter(
      (order) => includeNew || ids.has(String(order.id)),
    )
    const unchecked = selected.filter((order) => !order.delivery.printCheckedAt)
    if (unchecked.length) {
      const printCheckedAt = new Date().toISOString()
      const saved = await savePrintState(
        unchecked.map((order) => ({ order, printCheckedAt })),
        AbortSignal.timeout(20_000),
      )
      if (!currentPrintRegistry(generation)) return
      if (!saved) {
        registryTtnMessage.value =
          'Не удалось подтвердить сохранение отметок. Часть могла сохраниться на сервере; обновите заказы.'
        return
      }
      for (const order of unchecked) order.delivery.printCheckedAt = printCheckedAt
      cacheDemoOrders()
    }
    if (includeNew && currentPrintRegistry(generation)) {
      printRegistryOrderIds.value = selected.map((order) => order.id)
      registryTtnMessage.value = 'Реестр обновлён.'
    }
  } catch (error) {
    if (!currentPrintRegistry(generation)) return
    registryTtnMessage.value = 'Ошибка подготовки реестра.'
    showSyncError(error instanceof Error ? error.message : 'Ошибка подготовки реестра.')
  } finally {
    isPreparingPrintRegistry.value = false
  }
}

async function checkPrintRegistryTtn() {
  if (
    !supabase ||
    isGuest.value ||
    isCheckingRegistryTtn.value ||
    isPreparingPrintRegistry.value ||
    isUpdatingPrintRegistry.value ||
    printRegistryMode.value !== 'draft'
  )
    return
  const generation = printRegistryGeneration
  const controller = new AbortController()
  registryTtnController = controller
  const active = () => currentPrintRegistry(generation) && !controller.signal.aborted
  isCheckingRegistryTtn.value = true
  registryTtnMessage.value = ''
  registryTtnProgress.value = { checked: 0, total: 0 }
  try {
    if (!(await waitForPendingSaves()) || !active()) return
    const enabled = await loadEnabledBulkMarketplaces(
      AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
    )
    if (!active()) return
    const candidates = missingPrintRegistryTtnOrders()
    const ordersWithoutTtn = candidates.filter(
      (order) => enabled[order.platform as keyof typeof enabled],
    )
    const pausedCount = candidates.length - ordersWithoutTtn.length
    let syncErrors = 0
    const deadline = Date.now() + 30_000
    registryTtnProgress.value = { checked: 0, total: ordersWithoutTtn.length }
    const changedOrderIds = new Set<string>()
    const confirmedOrderIds = new Set<string>()
    const functions = supabase.functions
    const syncConcurrency = 4
    for (let index = 0; index < ordersWithoutTtn.length; index += syncConcurrency) {
      if (!active()) return
      const timeLeft = deadline - Date.now()
      if (timeLeft <= 0) break
      const batch = ordersWithoutTtn.slice(index, index + syncConcurrency)
      const results = await Promise.all(
        batch.map(async (order) => {
          const functionName =
            order.platform === 'Пром'
              ? 'sync-prom-orders'
              : order.platform === 'Эпицентр'
                ? 'sync-epicentr-orders'
                : 'sync-kasta-orders'
          const body =
            order.platform === 'Каста'
              ? { externalId: order.externalId }
              : {
                  externalId: order.externalId,
                  manual: orderSyncSnapshot(orderWithRegistryFinancialsRestored(order)),
                }
          try {
            const { data, error } = await functions.invoke(functionName, {
              method: 'POST',
              body,
              signal: AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(Math.min(timeLeft, 12_000)),
              ]),
            })
            return { order, data, error }
          } catch {
            return { order, data: null, error: true }
          }
        }),
      )
      if (!active()) return
      registryTtnProgress.value = { checked: index + batch.length, total: ordersWithoutTtn.length }
      for (const { order, data, error } of results) {
        if (error || !data?.ok || data.skipped) {
          syncErrors += 1
          continue
        }
        if (order.remoteId) confirmedOrderIds.add(order.remoteId)
        for (const id of Array.isArray(data.changedOrderIds) ? data.changedOrderIds : [])
          if (typeof id === 'string') changedOrderIds.add(id)
      }
    }
    if (!active()) return
    const registryRefreshIds = new Set([...confirmedOrderIds, ...changedOrderIds])
    if (registryRefreshIds.size) {
      const readbackSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      const registryRefreshSucceeded = await refreshRemoteOrders(
        [...registryRefreshIds],
        readbackSignal,
        true,
      )
      if (!active()) return
      if (!registryRefreshSucceeded) {
        registryTtnMessage.value =
          'Не удалось полностью обновить проверенные ТТН. Заказы сохранены; повторите проверку.'
        return
      }
    }

    const remaining = registryTtnProgress.value.total - registryTtnProgress.value.checked
    const messages = [
      `Проверено ${registryTtnProgress.value.checked} из ${registryTtnProgress.value.total} заказов без ТТН.`,
    ]
    if (syncErrors) messages.push(`Ошибок: ${syncErrors}.`)
    if (pausedCount) messages.push(`Пропущено на паузе: ${pausedCount}.`)
    if (remaining) messages.push(`Не проверено: ${remaining}. Повторите проверку.`)
    if (hasNewPrintRegistryOrders.value)
      messages.push('Новые ТТН найдены. Нажмите «Обновить реестр».')
    if (active()) registryTtnMessage.value = messages.join(' ')
  } catch (error) {
    if (!active()) return
    registryTtnMessage.value = 'Не удалось проверить ТТН. Попробуйте ещё раз.'
    showSyncError(error instanceof Error ? error.message : 'Ошибка проверки ТТН.')
  } finally {
    if (registryTtnController === controller) registryTtnController = null
    if (generation === printRegistryGeneration) isCheckingRegistryTtn.value = false
  }
}

function closePrintRegistry() {
  if (isPreparingPrintRegistry.value || isUpdatingPrintRegistry.value) return
  ++printRegistryGeneration
  registryTtnController?.abort()
  registryTtnController = null
  isCheckingRegistryTtn.value = false
  printRegistryMode.value = null
  printRegistryOrderIds.value = []
}

function showPrintRegistryHistory() {
  printRegistryMode.value = 'history'
}

function showCurrentPrintRegistry() {
  printRegistryMode.value = 'draft'
}

async function savePrintState(
  updates: Array<{
    order: Order
    printCheckedAt?: string | null
    printedAt?: string | null
  }>,
  signal?: AbortSignal,
) {
  if (!supabase || isGuest.value || isUpdatingPrintRegistry.value) return false
  const missingRemoteOrder = updates.find((update) => !update.order.remoteId)
  if (missingRemoteOrder) {
    await persistOrders(missingRemoteOrder.order)
    await waitForPendingSaves()
  }
  if (updates.some((update) => !update.order.remoteId)) {
    showSyncError('Не удалось сохранить отметку: один из заказов ещё не записан в базе.')
    return false
  }

  isUpdatingPrintRegistry.value = true
  try {
    const { data, error } = await supabase.functions.invoke('update-order-print-state', {
      method: 'POST',
      signal,
      body: {
        updates: updates.map((update) => ({
          orderId: update.order.remoteId,
          ...('printCheckedAt' in update ? { printCheckedAt: update.printCheckedAt } : {}),
          ...('printedAt' in update ? { printedAt: update.printedAt } : {}),
        })),
      },
    })
    if (error || !data?.ok) {
      showSyncError(data?.message ?? error?.message ?? 'Не удалось сохранить отметки печати.')
      return false
    }
    return true
  } catch (error) {
    showSyncError(error instanceof Error ? error.message : 'Не удалось сохранить отметки печати.')
    return false
  } finally {
    isUpdatingPrintRegistry.value = false
  }
}

async function handlePrintCheckedChange(order: Order, checked: boolean) {
  const printCheckedAt = checked ? new Date().toISOString() : null
  if (!(await savePrintState([{ order, printCheckedAt }]))) return
  order.delivery.printCheckedAt = printCheckedAt ?? undefined
  cacheDemoOrders()
}

async function handlePrintCheckAll(checked: boolean) {
  const registryOrders = printRegistryOrders.value
  if (!registryOrders.length) return
  const printCheckedAt = checked ? new Date().toISOString() : null
  if (!(await savePrintState(registryOrders.map((order) => ({ order, printCheckedAt }))))) return
  for (const order of registryOrders) order.delivery.printCheckedAt = printCheckedAt ?? undefined
  cacheDemoOrders()
}

async function markPrintRegistryPrinted() {
  const registryOrders = printRegistryOrders.value.filter((order) => order.delivery.printCheckedAt)
  if (!registryOrders.length) return
  if (!window.confirm(`Отметить распечатанными ${registryOrders.length} заказов?`)) return
  const printedAt = new Date().toISOString()
  if (!(await savePrintState(registryOrders.map((order) => ({ order, printedAt }))))) return
  for (const order of registryOrders) order.delivery.printedAt = printedAt
  cacheDemoOrders()
  closePrintRegistry()
  showSyncMessage(`Распечатанными отмечено заказов: ${registryOrders.length}.`)
}

async function restoreUncheckedPrintedOrders() {
  const uncheckedOrders = printRegistryOrders.value.filter(
    (order) => order.delivery.printedAt && !order.delivery.printCheckedAt,
  )
  if (!uncheckedOrders.length) return
  if (!window.confirm(`Вернуть ${uncheckedOrders.length} заказов в нераспечатанные?`)) return
  if (
    !(await savePrintState(
      uncheckedOrders.map((order) => ({ order, printCheckedAt: null, printedAt: null })),
    ))
  )
    return
  for (const order of uncheckedOrders) {
    order.delivery.printCheckedAt = undefined
    order.delivery.printedAt = undefined
  }
  cacheDemoOrders()
  showSyncMessage(`Возвращено в нераспечатанные: ${uncheckedOrders.length}.`)
}

async function restorePrintedOrder(order: Order) {
  if (!window.confirm(`Вернуть заказ ${order.displayNumber ?? order.id} в нераспечатанные?`)) return
  if (!(await savePrintState([{ order, printCheckedAt: null, printedAt: null }]))) return
  order.delivery.printCheckedAt = undefined
  order.delivery.printedAt = undefined
  cacheDemoOrders()
}

function toggleCancellations() {
  isShowingCancellations.value = !isShowingCancellations.value
  if (isShowingCancellations.value) {
    isShowingReturns.value = false
    isShowingUnshipped.value = false
    platformFilter.value = 'all'
    isShowingUnpaidOnly.value = false
    isShowingNotInExcel.value = false
  }
}

function toggleReturns() {
  isShowingReturns.value = !isShowingReturns.value
  if (isShowingReturns.value) {
    isShowingCancellations.value = false
    isShowingUnshipped.value = false
    platformFilter.value = 'all'
    isShowingUnpaidOnly.value = false
    isShowingNotInExcel.value = false
  }
}

function toggleUnshipped() {
  isShowingUnshipped.value = !isShowingUnshipped.value
  if (isShowingUnshipped.value) {
    isShowingCancellations.value = false
    isShowingReturns.value = false
    isShowingUnpaidOnly.value = false
    isShowingNotInExcel.value = false
    platformFilter.value = 'all'
    searchQuery.value = ''
  }
}

function toggleUnpaidOrders() {
  isShowingUnpaidOnly.value = !isShowingUnpaidOnly.value
  if (isShowingUnpaidOnly.value) {
    isShowingCancellations.value = false
    isShowingReturns.value = false
    isShowingUnshipped.value = false
    isShowingNotInExcel.value = false
  }
}

function toggleNotInExcel() {
  if (isPromRegistryView.value) return
  isShowingNotInExcel.value = !isShowingNotInExcel.value
  if (isShowingNotInExcel.value) {
    isShowingCancellations.value = false
    isShowingReturns.value = false
    isShowingUnshipped.value = false
    isShowingUnpaidOnly.value = false
    platformFilter.value = 'all'
  }
}

function scrollOrdersToTop() {
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
}

const summary = computed(() => {
  const sum = (items: Order[], getter: (order: Order) => number) =>
    items.reduce((total, order) => total + getter(order), 0)
  return {
    today: {
      orders: ordersForToday.value.length,
      totalOrders: ordersForToday.value.length + orders.value.filter(
        (order) => !isCancelledOrReturned(order) && orderStatusTone(order) === 'blue' &&
          !includeInTurnoverReport(order, displayOrderStatus(order.status)),
      ).length,
      turnover: sum(ordersForToday.value, getNetOrderAmount),
      planned: sum(ordersForToday.value, getPlannedProfit),
    },
    period: {
      orders: ordersForSelectedPeriod.value.length,
      turnover: sum(ordersForSelectedPeriod.value, getNetOrderAmount),
      planned: sum(ordersForSelectedPeriod.value, getPlannedProfit),
      actual: sum(ordersForSelectedPeriod.value.filter(hasActualFinancialResult), getActualProfit),
    },
    previous: {
      orders: ordersForPreviousPlatformSummary.value.length,
      turnover: sum(ordersForPreviousPlatformSummary.value, getNetOrderAmount),
      planned: sum(ordersForPreviousPlatformSummary.value, getPlannedProfit),
      actual: sum(
        ordersForPreviousPlatformSummary.value.filter(hasActualFinancialResult),
        getActualProfit,
      ),
    },
  }
})

function platformOrderMetrics(platformOrders: Order[]) {
  return {
    count: platformOrders.length,
    turnover: platformOrders.reduce((sum, order) => sum + getNetOrderAmount(order), 0),
    planned: platformOrders.reduce((sum, order) => sum + getPlannedProfit(order), 0),
    actual: platformOrders
      .filter(hasActualFinancialResult)
      .reduce((sum, order) => sum + getActualProfit(order), 0),
  }
}

const platformSummary = computed(() =>
  platformOptions.map((platform) => ({
    platform,
    ...platformOrderMetrics(
      ordersForPlatformSummary.value.filter((order) => orderBusinessPlatform(order) === platform),
    ),
    previous: platformOrderMetrics(
      ordersForPreviousPlatformSummary.value.filter(
        (order) => orderBusinessPlatform(order) === platform,
      ),
    ),
  })).filter((item) => item.count > 0),
)

function createProduct(): OrderProduct {
  return { id: crypto.randomUUID(), name: '', size: '', quantity: 1, price: 0, cost: 0 }
}

function marketplacePriceLinkKey(platform: Platform, marketplaceProductKey: string) {
  return `${platform}:${marketplaceProductKey}`
}

async function refreshLinkedPriceProductKeys() {
  if (!supabase) return
  const { data: priceLinks, error } = await supabase
    .from('crm_product_price_links')
    .select('platform, marketplace_product_key')
  if (error) {
    console.error('Не удалось загрузить привязки себестоимости:', error)
    return
  }
  linkedPriceProductKeys.value = new Set(
    (priceLinks ?? []).map((link) =>
      marketplacePriceLinkKey(link.platform as Platform, String(link.marketplace_product_key)),
    ),
  )
}

function canLinkProductPrice(order: Order, product: OrderProduct) {
  return (
    ['Пром', 'Эпицентр', 'Каста'].includes(order.platform) &&
    Boolean(order.remoteId) &&
    Boolean(order.externalId) &&
    product.position !== undefined
  )
}

function isProductPriceLinked(order: Order, product: OrderProduct) {
  if (product.priceItemId) return true
  return Boolean(
    product.marketplaceProductKey &&
    linkedPriceProductKeys.value.has(
      marketplacePriceLinkKey(order.platform, product.marketplaceProductKey),
    ),
  )
}

function isFamilyPriceLinkKey(platform: Platform, key: string) {
  if (platform === 'Пром') return /^(?:variation_group|sku|external|product):/.test(key)
  if (platform === 'Эпицентр') return /^(?:model|product|offer):/.test(key)
  if (platform === 'Каста') return /^(?:supplier|product):/.test(key) && !key.includes('|size:')
  return false
}

async function refreshPriceLinkProductKey(order: Order, product: OrderProduct) {
  if (
    !supabase ||
    !order.externalId ||
    !order.remoteId ||
    product.position === undefined ||
    isMarketplaceSyncBusy.value
  )
    return product.marketplaceProductKey ?? ''

  try {
    const enabled = await loadEnabledBulkMarketplaces()
    if (!enabled[order.platform as keyof typeof enabled]) {
      showSyncError(
        `${order.platform}: автообновление на паузе. Обновите заказ вручную перед привязкой товара.`,
      )
      return ''
    }
  } catch {
    showSyncError('Не удалось проверить настройки маркетплейсов перед привязкой товара.')
    return ''
  }

  const functionName =
    order.platform === 'Пром'
      ? 'sync-prom-orders'
      : order.platform === 'Эпицентр'
        ? 'sync-epicentr-orders'
        : 'sync-kasta-orders'
  const body =
    order.platform === 'Каста'
      ? { externalId: order.externalId }
      : {
          externalId: order.externalId,
          manual: orderSyncSnapshot(orderWithRegistryFinancialsRestored(order)),
        }
  const { data, error } = await supabase.functions.invoke(functionName, { method: 'POST', body })
  if (error || !data?.ok || data?.skipped) {
    showSyncError(
      data?.skipped
        ? 'Автообновление товара пропущено на сервере.'
        : (data?.message ??
            error?.message ??
            'Не удалось обновить идентификатор товара перед привязкой.'),
    )
    return ''
  }

  const { data: rows, error: itemError } = await supabase
    .from('crm_order_items')
    .select('position, product_name, marketplace_product_key')
    .eq('order_id', order.remoteId)
    .order('position')
  if (itemError) {
    showSyncError(`Не удалось проверить товар перед привязкой: ${itemError.message}`)
    return ''
  }
  const refreshedItem =
    (rows ?? []).find(
      (row) => Number(row.position) === product.position && row.product_name === product.name,
    ) ?? (rows ?? []).find((row) => row.product_name === product.name)
  const refreshedKey = String(refreshedItem?.marketplace_product_key ?? '').trim()
  if (!refreshedKey) {
    showSyncError('Площадка не вернула стабильный идентификатор товара без привязки к размеру.')
    return ''
  }
  void refreshOrdersAfterMarketplaceSync(data)
  return refreshedKey
}

async function openProductPriceLink(order: Order, product: OrderProduct) {
  if (isGuest.value || !canLinkProductPrice(order, product)) return
  if (order.platform !== 'Пром' && order.platform !== 'Эпицентр' && order.platform !== 'Каста')
    return
  const remoteId = order.remoteId
  const position = product.position
  if (!remoteId || position === undefined) return

  let linkProductKey = product.marketplaceProductKey ?? ''
  if (!linkProductKey || !isFamilyPriceLinkKey(order.platform, linkProductKey)) {
    linkProductKey = await refreshPriceLinkProductKey(order, product)
    if (!linkProductKey || !isFamilyPriceLinkKey(order.platform, linkProductKey)) return
  }

  const query = {
    linkMode: '1' as const,
    linkPlatform: order.platform,
    linkProductKey,
    linkOrderRemoteId: remoteId,
    linkPosition: String(position),
    linkTitle: product.name,
    ...(product.size ? { linkSize: product.size } : {}),
    returnOrder: String(order.id),
    ...(searchQuery.value ? { returnSearch: searchQuery.value } : {}),
    ...(isPromRegistryDraft.value ? { returnRegistry: '1' as const } : {}),
  }
  savePriceLinkNavigationIntent(query)
  await router.push({ path: '/prices', query })
}

function updateDraftUsdCost(product: OrderProduct, event: Event) {
  const value = Number((event.target as HTMLInputElement).value.replace(',', '.'))
  if (!Number.isFinite(value)) return
  const rate = usdRateForOrderDate(orderDraft.value.date)
  if (value !== 0 && rate <= 0) {
    orderDraftError.value = 'Нет курса USD на дату заказа. Добавьте курс в прайсе.'
    return
  }
  product.costManual = true
  product.costUsd = value
  if (value !== 0) product.cost = value * rate
}

function createOrderDraft(): Order {
  return {
    id:
      Math.max(
        0,
        ...orders.value
          .map((order) => order.orderNumber ?? Number(order.id))
          .filter(Number.isFinite),
      ) + 1,
    date: todayKey(),
    time: currentTime(),
    customer: '',
    phone: '',
    platform: 'Р/С',
    status: 'Новый',
    products: [createProduct()],
    shipping: 0,
    paymentAmount: 0,
    acquiring: 0,
    extraExpenses: 0,
    delivery: {
      carrier: 'Новая почта',
      ttn: '',
      recipient: '',
      recipientPhone: '',
      city: '',
      address: '',
      status: 'Запланировано',
      payer: 'Получатель',
      paymentMethod: '',
    },
  }
}

function orderWithRegistryFinancialsRestored(order: Order): Order {
  if (!isPromRegistryDraft.value) return order
  const original = promRegistryOriginalFinancials.get(order.id)
  if (!original) return order
  return {
    ...order,
    paymentAmount: original.paymentAmount,
    acquiring: original.acquiring,
    acquiringPercent: original.acquiringPercent,
    delivery: { ...order.delivery, paymentAmount: original.paymentAmount },
  }
}

function incrementPendingLocalSaves(savedOrders: Order[]) {
  const remoteIds = new Set(
    savedOrders
      .map((savedOrder) => savedOrder.remoteId)
      .filter((remoteId): remoteId is string => typeof remoteId === 'string'),
  )
  for (const remoteId of remoteIds)
    pendingLocalOrderSaves.set(remoteId, (pendingLocalOrderSaves.get(remoteId) ?? 0) + 1)
  return remoteIds
}

function decrementPendingLocalSaves(remoteIds: Set<string>) {
  for (const remoteId of remoteIds) {
    const remaining = (pendingLocalOrderSaves.get(remoteId) ?? 1) - 1
    if (remaining > 0) {
      pendingLocalOrderSaves.set(remoteId, remaining)
      continue
    }
    pendingLocalOrderSaves.delete(remoteId)
    if (deferredRemoteOrderIds.delete(remoteId)) queueRemoteOrderRefresh(remoteId)
  }
}

function persistOrders(order?: Order) {
  if (isGuest.value) return Promise.resolve()
  const confirmedSnapshot = (value: Order) => cloneOrder(orderWithRegistryFinancialsRestored(value))
  const cacheWriteSafe = editingOrderCell.value === null
  const cacheVersions = new Map(remoteOrderVersions)
  const savedOrders = order ? [confirmedSnapshot(order)] : orders.value.map(confirmedSnapshot)
  const localOrders = orders.value.map(confirmedSnapshot)
  for (const savedOrder of savedOrders) markRemoteOrderLocallyChanged(savedOrder.remoteId)
  const pendingRemoteIds = incrementPendingLocalSaves(savedOrders)
  persistenceQueue = persistenceQueue
    .catch((error: unknown) => console.error('Не удалось сохранить заказ:', error))
    .then(async () => {
      const confirmedOrders = await persistOrdersNow(savedOrders, localOrders)
      if (confirmedOrders && cacheWriteSafe) {
        persistConfirmedRemoteOrdersSessionCache(confirmedOrders, cacheVersions)
      }
    })
    .finally(() => decrementPendingLocalSaves(pendingRemoteIds))
  return persistenceQueue
}

function serializeOrder(order: Order) {
  return {
    remoteId: order.remoteId,
    order_label: order.displayNumber ?? null,
    order_number: order.orderNumber ?? Number(order.id),
    order_date: order.date,
    order_time: order.time ?? null,
    customer: order.customer,
    phone: order.phone,
    customer_email: order.customerEmail ?? null,
    customer_comment: order.customerComment ?? null,
    internal_comment: order.internalComment ?? null,
    platform: order.platform,
    status: order.status,
    shipping: order.shipping,
    acquiring: order.acquiring,
    acquiring_percent: order.acquiringPercent ?? null,
    extra_expenses: order.extraExpenses ?? 0,
    delivery: { ...order.delivery, paymentAmount: order.paymentAmount },
    items: order.products.map((product) => ({
      product_name: product.name,
      size: product.size,
      quantity: product.quantity,
      price: product.price,
      image_url: product.imageUrl ?? null,
      cost: product.cost,
      cost_usd: product.costUsd ?? 0,
      marketplace_product_key: product.marketplaceProductKey ?? null,
      cost_manual: product.costManual ?? false,
      price_item_id: product.priceItemId ?? null,
      royalty_percent: product.royaltyPercent ?? null,
      royalty_amount: product.royaltyAmount ?? null,
      royalty_manual: product.royaltyManual ?? false,
    })),
  }
}

function productReturnKey(order: Order, product: OrderProduct) {
  return `${order.remoteId ?? ''}:${product.position ?? -1}`
}

function returnSignalLabel(order: Order) {
  const lifecycleState = getOrderLifecycleState(order, displayOrderStatus(order.status))
  if (lifecycleState === 'cancelled_before_shipment') return null
  if (lifecycleState === 'return_completed') return 'Возврат принят'
  if (lifecycleState === 'return_partial') return 'Возврат принят частично'
  if (isReturnArrivedDelivery(order.delivery)) return 'Возврат прибыл'
  if (order.delivery.trackingReturnInProgress) return 'Возвращается'
  if (order.delivery.trackingNormalizedStatus === 'returning') return 'Возвращается'
  if (order.delivery.trackingNormalizedStatus === 'returned') return 'Возврат прибыл'
  if (/повер|возврат|return|refund/i.test(order.status)) return 'Возврат заявлен'
  if (hasPhysicalShipmentMovement(order) && /скас|отмен|cancel/i.test(order.status))
    return 'Отменён после отправки — ожидается возврат'
  return null
}

function isReturnEditorOpen(order: Order) {
  return returnEditorOrderId.value === order.id
}

function returnDraftQuantity(order: Order, product: OrderProduct) {
  return returnDraftQuantities.value[productReturnKey(order, product)] ?? '0'
}

function openReturnEditor(order: Order) {
  if (
    isGuest.value ||
    !order.remoteId ||
    !order.delivery.printedAt ||
    !hasPhysicalShipmentMovement(order)
  )
    return
  if (isReturnEditorOpen(order)) {
    returnEditorOrderId.value = null
    return
  }
  returnEditorOrderId.value = order.id
  returnDraftQuantities.value = Object.fromEntries(
    order.products.map((product) => [
      productReturnKey(order, product),
      String(product.returnedQuantity ?? 0),
    ]),
  )
  returnDraftDate.value = new Date().toISOString().slice(0, 10)
}

function acceptWholeReturnDraft(order: Order) {
  for (const product of order.products) {
    returnDraftQuantities.value[productReturnKey(order, product)] = String(product.quantity)
  }
}

function isOrderFullyReturned(order: Order) {
  return (
    order.products.length > 0 &&
    order.products.every(
      (product) => product.quantity > 0 && (product.returnedQuantity ?? 0) >= product.quantity,
    )
  )
}

const sheetSync = sheetQueue(async (ids, deleted) => {
  if (!supabase || !user.value || isGuest.value) return { ok: false, paused: true }
  const owner = user.value.id
  const { data, error } = await supabase.functions.invoke('crm-sheet-export', { body: { ids, deleted } })
  if (error) throw error
  if (user.value?.id === owner && data?.ok && Array.isArray(data.copiedIds)) {
    const copied = new Set<string>(data.copiedIds)
    for (const order of orders.value) {
      if (order.remoteId && copied.has(order.remoteId)) order.excelCopied = true
    }
  }
  return data
}, showSyncError)

function queueSheetOrders(list: Order[]) {
  if (user.value && !isGuest.value) sheetSync.enqueue(user.value.id, list)
}

async function saveAcceptedReturns(order: Order) {
  if (
    !supabase ||
    isGuest.value ||
    isSavingReturn.value ||
    !order.remoteId ||
    !order.delivery.printedAt ||
    !hasPhysicalShipmentMovement(order) ||
    !order.products.length ||
    !returnDraftDate.value
  )
    return
  const products = order.products.filter(
    (product): product is OrderProduct & { position: number } => product.position !== undefined,
  )
  if (products.length !== order.products.length) {
    showSyncError('Не удалось определить позиции заказа для возврата.')
    return
  }
  const returnedProducts = products.map((product) => ({
    product,
    returnedQuantity: Number(returnDraftQuantity(order, product)),
  }))
  if (
    returnedProducts.some(
      ({ product, returnedQuantity }) =>
        !Number.isInteger(returnedQuantity) ||
        returnedQuantity < 0 ||
        returnedQuantity > product.quantity,
    )
  ) {
    showSyncError('Укажите целое количество возврата в пределах количества позиции.')
    return
  }
  if (
    returnedProducts.every(({ returnedQuantity }) => returnedQuantity === 0) &&
    products.every((product) => (product.returnedQuantity ?? 0) === 0)
  ) {
    showSyncError('Укажите хотя бы одну принятую к возврату позицию.')
    return
  }
  const reductions = returnedProducts.filter(
    ({ product, returnedQuantity }) => returnedQuantity < (product.returnedQuantity ?? 0),
  )
  if (
    reductions.length &&
    !window.confirm('Уменьшение принятого возврата вернёт себестоимость в долг. Продолжить?')
  )
    return
  isSavingReturn.value = true
  const { error } = await supabase.from('crm_order_item_returns').upsert(
    returnedProducts.map(({ product, returnedQuantity }) => ({
      order_id: order.remoteId,
      item_position: product.position,
      product_name: product.name,
      returned_quantity: returnedQuantity,
      returned_at: returnDraftDate.value,
    })),
    { onConflict: 'order_id,item_position' },
  )
  isSavingReturn.value = false
  if (error) {
    showSyncError(`Не удалось сохранить возврат: ${error.message}`)
    return
  }
  for (const { product, returnedQuantity } of returnedProducts) {
    product.returnedQuantity = returnedQuantity
    product.returnedAt = returnDraftDate.value
  }
  void bankBalancesCard.value?.refreshDebt()
  returnEditorOrderId.value = null
  queueSheetOrders([orderWithRegistryFinancialsRestored(order)])
  showSyncMessage(`Принятый возврат по заказу № ${order.id} сохранён.`)
}

async function persistOrdersNow(savedOrders: Order[], localOrders = orders.value) {
  if (isGuest.value) return null
  if (!supabase) {
    window.localStorage.setItem(storageKey, JSON.stringify(localOrders))
    return null
  }
  const { data, error } = await supabase.functions.invoke('save-crm-orders', {
    method: 'POST',
    body: {
      orders: savedOrders.map(serializeOrder),
    },
  })
  if (error || !data?.ok)
    throw new Error(data?.message ?? error?.message ?? 'Не удалось сохранить заказы.')
  for (const saved of data.saved as Array<{ orderNumber: number; remoteId: string }>) {
    const matchesSavedOrder = (item: Order) =>
      item.remoteId === saved.remoteId || (item.orderNumber ?? item.id) === saved.orderNumber
    const liveOrder = orders.value.find(matchesSavedOrder)
    if (liveOrder) liveOrder.remoteId = saved.remoteId
    const cachedOrder = localOrders.find(matchesSavedOrder)
    if (cachedOrder) cachedOrder.remoteId = saved.remoteId
    const snapshot = savedOrders.find(matchesSavedOrder)
    if (snapshot) snapshot.remoteId = saved.remoteId
  }
  queueSheetOrders(savedOrders)
  void bankBalancesCard.value?.refreshDebt()
  return localOrders
}

async function signIn() {
  if (isSigningIn.value) return
  if (!supabase) {
    authError.value = 'Supabase не настроен.'
    return
  }
  isSigningIn.value = true
  authError.value = ''
  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: email.value,
      password: password.value,
    })
    if (error) {
      authError.value = error.message
      return
    }
    password.value = ''
    user.value = data.user
    await loadRemoteOrders()
    initializeLabelReminders()
    startAutomaticOrdersRefresh()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Не удалось войти в CRM.'
    if (user.value) showSyncError(message)
    else authError.value = message
  } finally {
    isSigningIn.value = false
  }
}

async function signOut() {
  clearRemoteOrdersSessionCache()
  await supabase?.auth.signOut()
  user.value = null
  sheetSync.stop()
  window.location.reload()
}

async function syncEpicentrOrders(full = false, fullSyncResults?: string[]) {
  if (!supabase || isGuest.value || isSyncingEpicentr.value) return
  isSyncingEpicentr.value = true
  if (!(await waitForPendingSaves())) {
    isSyncingEpicentr.value = false
    return
  }
  syncEpicentrMessage.value = ''
  const { data, error } = await supabase.functions.invoke('sync-epicentr-orders', {
    method: 'POST',
    body: full ? { full: true } : undefined,
  })
  isSyncingEpicentr.value = false
  if (error || !data?.ok || data?.skipped === 'paused') {
    const errorMessage = data?.skipped === 'paused'
      ? 'Эпицентр: синхронизация пропущена, площадка на паузе.'
      : (data?.message ?? error?.message ?? 'Не удалось обновить заказы Эпицентра.')
    if (fullSyncResults) fullSyncResults.push(`Эпицентр: ошибка — ${errorMessage}`)
    else showSyncError(errorMessage)
    return
  }
  const message = full
    ? `Эпицентр: полная синхронизация — найдено ${data.received}, обновлено ${data.updated}, добавлено ${data.created}.`
    : `Эпицентр: найдено ${data.received}, добавлено новых ${data.created}, уже есть ${data.skipped ?? 0} — не изменены.`
  if (fullSyncResults) fullSyncResults.push(message)
  else showSyncMessage(message)
  await refreshOrdersAfterMarketplaceSync(data)
}

async function syncPromOrders(full = false, fullSyncResults?: string[]) {
  if (!supabase || isGuest.value || isSyncingProm.value) return
  isSyncingProm.value = true
  if (!(await waitForPendingSaves())) {
    isSyncingProm.value = false
    return
  }
  syncEpicentrMessage.value = ''
  const { data, error } = await supabase.functions.invoke('sync-prom-orders', {
    method: 'POST',
    body: full ? { full: true } : undefined,
  })
  isSyncingProm.value = false
  if (error || !data?.ok || data?.skipped === 'paused') {
    const errorMessage = data?.skipped === 'paused'
      ? 'Prom: синхронизация пропущена, площадка на паузе.'
      : (data?.message ?? error?.message ?? 'Не удалось обновить заказы Prom.')
    if (fullSyncResults) fullSyncResults.push(`Prom: ошибка — ${errorMessage}`)
    else showSyncError(errorMessage)
    return
  }
  const message = full
    ? `Prom: полная синхронизация — найдено ${data.received}, обновлено ${data.updated}, добавлено ${data.created}.`
    : `Prom: найдено ${data.received}, добавлено новых ${data.created}, уже есть ${data.skipped ?? 0} — не изменены.`
  if (fullSyncResults) fullSyncResults.push(message)
  else showSyncMessage(message)
  await refreshOrdersAfterMarketplaceSync(data)
}

function isPromDeliveredOrderSelected(order: Order) {
  return selectedPromDeliveredOrderIds.value.has(String(order.id))
}

function togglePromDeliveredOrder(order: Order, checked: boolean) {
  const next = new Set(selectedPromDeliveredOrderIds.value)
  const id = String(order.id)
  if (checked) next.add(id)
  else next.delete(id)
  selectedPromDeliveredOrderIds.value = next
}

function selectAllPromDeliveredOrders() {
  selectedPromDeliveredOrderIds.value = new Set(
    promDeliveredConfirmationOrders.value.map((order) => String(order.id)),
  )
}

function togglePromDeliveredTtnSearch(order: Order, checked: boolean) {
  const { ttn } = order.delivery
  if (checked) {
    isShowingUnshipped.value = false
    searchQuery.value = ttn
    expandedOrderId.value = order.id
    return
  }
  if (searchQuery.value === ttn) searchQuery.value = ''
  if (expandedOrderId.value === order.id) expandedOrderId.value = null
}

async function confirmPromDeliveredOrders() {
  if (
    !supabase ||
    isGuest.value ||
    isConfirmingPromDelivered.value ||
    isDismissingPromDelivered.value
  )
    return
  const selectedOrders = selectedPromDeliveredOrders.value
  if (!selectedOrders.length) return
  if (!window.confirm(`Перевести ${selectedOrders.length} заказов Prom в статус «Виконано»?`))
    return

  const completeExternalIds = selectedOrders
    .map((order) => order.externalId)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
  if (completeExternalIds.length !== selectedOrders.length) {
    showSyncError('Не удалось определить ID всех выбранных заказов Prom.')
    return
  }

  isConfirmingPromDelivered.value = true
  try {
    const { data, error } = await supabase.functions.invoke<{
      ok?: boolean
      message?: string
      completed?: number
      changedOrderIds?: string[]
      skipped?: string
    }>('sync-prom-orders', {
      method: 'POST',
      body: { completeExternalIds },
    })
    if (data?.skipped) {
      showSyncError('Prom на паузе: статусы заказов не изменены.')
      return
    }
    if (error || !data?.ok) {
      showSyncError(data?.message ?? error?.message ?? 'Не удалось изменить статусы заказов Prom.')
      return
    }
    selectedPromDeliveredOrderIds.value = new Set()
    for (const order of selectedOrders) {
      if (!data.changedOrderIds?.includes(String(order.remoteId))) continue
      if (order.delivery.ttn === searchQuery.value) searchQuery.value = ''
      if (expandedOrderId.value === order.id) expandedOrderId.value = null
    }
    await refreshOrdersAfterMarketplaceSync(data)
    showSyncMessage(
      `Prom: подтверждено выполненных заказов — ${data.completed ?? selectedOrders.length}.`,
    )
  } finally {
    isConfirmingPromDelivered.value = false
  }
}

async function dismissPromDeliveredOrders() {
  if (
    !supabase ||
    isGuest.value ||
    isConfirmingPromDelivered.value ||
    isDismissingPromDelivered.value
  )
    return
  const selectedOrders = selectedPromDeliveredOrders.value
  if (!selectedOrders.length) return

  const dismissCompletionExternalIds = selectedOrders
    .map((order) => order.externalId)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
  if (dismissCompletionExternalIds.length !== selectedOrders.length) {
    showSyncError('Не удалось определить ID всех выбранных заказов Prom.')
    return
  }

  isDismissingPromDelivered.value = true
  try {
    const { data, error } = await supabase.functions.invoke<{
      ok?: boolean
      message?: string
      dismissed?: number
      changedOrderIds?: string[]
      skipped?: string
    }>('sync-prom-orders', {
      method: 'POST',
      body: { dismissCompletionExternalIds },
    })
    if (data?.skipped) {
      showSyncError('Prom на паузе: подтверждения не изменены.')
      return
    }
    if (error || !data?.ok) {
      showSyncError(
        data?.message ?? error?.message ?? 'Не удалось убрать заказы из подтверждения Prom.',
      )
      return
    }
    selectedPromDeliveredOrderIds.value = new Set()
    await refreshOrdersAfterMarketplaceSync(data)
    showSyncMessage(`Prom: убрано из подтверждения — ${data.dismissed ?? selectedOrders.length}.`)
  } finally {
    isDismissingPromDelivered.value = false
  }
}

async function syncKastaOrders(full = false, fullSyncResults?: string[]) {
  if (!supabase || isGuest.value || isSyncingKasta.value) return
  isSyncingKasta.value = true
  if (!(await waitForPendingSaves())) {
    isSyncingKasta.value = false
    return
  }
  syncEpicentrMessage.value = ''
  const { data, error } = await supabase.functions.invoke('sync-kasta-orders', {
    method: 'POST',
    body: full ? { full: true } : undefined,
  })
  isSyncingKasta.value = false
  if (error || !data?.ok || data?.skipped) {
    const errorMessage = data?.skipped
      ? 'Каста: синхронизация пропущена, площадка на паузе.'
      : (data?.message ?? error?.message ?? 'Не удалось обновить заказы Касты.')
    if (fullSyncResults) fullSyncResults.push(`Каста: ошибка — ${errorMessage}`)
    else showSyncError(errorMessage)
    return
  }
  const message = full
    ? `Каста: полная синхронизация — найдено ${data.received}, обновлено ${data.updated}, добавлено ${data.created}.`
    : `Каста: найдено ${data.received}, добавлено ${data.created}, обновлено ${data.updated}, без изменений ${data.skippedUnchanged ?? data.skipped ?? 0}.`
  if (fullSyncResults) fullSyncResults.push(message)
  else showSyncMessage(message)
  await refreshOrdersAfterMarketplaceSync(data)
}

async function loadEnabledBulkMarketplaces(signal?: AbortSignal) {
  if (!supabase) throw new Error('Нет подключения к Supabase.')
  const query = supabase.from('crm_marketplace_settings').select('platform, enabled')
  const { data, error } = await (signal ? query.abortSignal(signal) : query)
  if (error) throw error
  // Missing or invalid settings must stop every bulk request, not silently enable a platform.
  return marketplaceEnabledFromRows(data ?? [])
}

async function syncNewAllPlatforms() {
  if (isMarketplaceSyncBusy.value || isGuest.value) return
  isSyncingAllPlatforms.value = true
  try {
    const enabled = await loadEnabledBulkMarketplaces()
    const syncResults: string[] = []
    if (enabled['Эпицентр']) await syncEpicentrOrders(false, syncResults)
    if (enabled['Пром']) await syncPromOrders(false, syncResults)
    if (enabled['Каста']) await syncKastaOrders(false, syncResults)
    if (!syncResults.length) {
      showSyncMessage('Все площадки отключены в настройках.')
    } else {
      const summary = syncResults.join('\n')
      if (syncResults.some((result) => result.includes(': ошибка — '))) showSyncError(summary)
      else showSyncMessage(summary)
    }
  } catch (error) {
    showSyncError(
      `Не удалось обновить заказы площадок: ${error instanceof Error ? error.message : String(error)}`,
    )
  } finally {
    isSyncingAllPlatforms.value = false
  }
}

async function syncFullAllPlatforms() {
  if (isMarketplaceSyncBusy.value || isGuest.value) return
  isSyncingAllPlatforms.value = true
  try {
    const enabled = await loadEnabledBulkMarketplaces()
    const activePlatforms = [
      ...(enabled['Эпицентр'] ? ['Эпицентр'] : []),
      ...(enabled['Пром'] ? ['Prom'] : []),
      ...(enabled['Каста'] ? ['Каста'] : []),
    ]
    if (!activePlatforms.length) {
      showSyncMessage('Все площадки отключены в настройках.')
      return
    }
    if (
      !window.confirm(
        `Полная синхронизация обновит заказы только включённых площадок: ${activePlatforms.join(', ')}. Продолжить?`,
      )
    )
      return
    const fullSyncResults: string[] = []
    if (enabled['Эпицентр']) await syncEpicentrOrders(true, fullSyncResults)
    if (enabled['Пром']) await syncPromOrders(true, fullSyncResults)
    if (enabled['Каста']) await syncKastaOrders(true, fullSyncResults)
    const summary = fullSyncResults.join('\n')
    if (fullSyncResults.some((result) => result.includes(': ошибка — '))) showSyncError(summary)
    else showSyncMessage(summary)
  } catch (error) {
    showSyncError(
      `Не удалось обновить заказы площадок: ${error instanceof Error ? error.message : String(error)}`,
    )
  } finally {
    isSyncingAllPlatforms.value = false
  }
}

async function syncDeliveryTracking() {
  if (!supabase || isGuest.value || isSyncingDelivery.value || syncingDeliveryOrderId.value) return
  isSyncingDelivery.value = true
  const { data, error } = await supabase.functions.invoke<{
    ok?: boolean
    message?: string
    checked?: number
    updated?: number
    failed?: number
  }>('sync-delivery-tracking', {
    method: 'POST',
    body: { force: true },
  })
  isSyncingDelivery.value = false
  if (error || !data?.ok) {
    showSyncError(data?.message ?? error?.message ?? 'Не удалось обновить статусы доставок.')
    return
  }
  showSyncMessage(
    `Доставки: проверено ${data.checked ?? 0}, обновлено ${data.updated ?? 0}, ошибок ${data.failed ?? 0}.`,
  )
}

async function syncOrderDelivery(order: Order) {
  const remoteId = order.remoteId
  if (
    !supabase ||
    isGuest.value ||
    isSyncingDelivery.value ||
    syncingDeliveryOrderId.value ||
    !remoteId ||
    !order.delivery.ttn.trim()
  )
    return
  if (!(await waitForPendingSaves())) return

  syncingDeliveryOrderId.value = remoteId
  try {
    const { data, error } = await supabase.functions.invoke<{
      ok?: boolean
      message?: string
      checked?: number
      updated?: number
      failed?: number
    }>('sync-delivery-tracking', {
      method: 'POST',
      body: { force: true, orderId: remoteId },
    })
    if (error || !data?.ok) {
      showSyncError(data?.message ?? error?.message ?? 'Не удалось обновить доставку заказа.')
      return
    }
    if ((data.failed ?? 0) > 0) {
      showSyncError('Перевозчик не вернул актуальный статус этой доставки.')
      return
    }
    if ((data.checked ?? 0) === 0) {
      showSyncError('Эту доставку не удалось проверить. Проверьте ТТН и перевозчика.')
      return
    }
    if (!(await refreshRemoteOrders([remoteId]))) {
      showSyncError('Доставка проверена, но карточку заказа не удалось обновить.')
      return
    }
    showInlineActionNotice(`delivery-sync:${order.id}`, 'Обновлено')
  } finally {
    syncingDeliveryOrderId.value = null
  }
}

async function syncKastaOrder(order: Order) {
  if (
    !supabase ||
    isGuest.value ||
    isSyncingAllPlatforms.value ||
    isSyncingKasta.value ||
    order.platform !== 'Каста' ||
    !order.externalId
  )
    return
  isSyncingKasta.value = true
  if (!(await waitForPendingSaves())) {
    isSyncingKasta.value = false
    return
  }
  syncEpicentrMessage.value = ''
  const { data, error } = await supabase.functions.invoke('sync-kasta-orders', {
    method: 'POST',
    body: { externalId: order.externalId },
  })
  isSyncingKasta.value = false
  if (data?.skipped) {
    showSyncError('Каста: сервер пропустил обновление заказа.')
    return
  }
  if (error || !data?.ok) {
    showSyncError(data?.message ?? error?.message ?? 'Не удалось обновить заказ Каста.')
    return
  }
  showSyncMessage(`Заказ № ${order.displayNumber ?? order.id} обновлён из Каста.`)
  await refreshOrdersAfterMarketplaceSync(data)
  showInlineActionNotice(`sync:${order.id}`, 'Синхронизировано')
}

async function syncPromOrder(order: Order) {
  if (
    !supabase ||
    isGuest.value ||
    isSyncingAllPlatforms.value ||
    isSyncingProm.value ||
    order.platform !== 'Пром' ||
    !order.externalId
  )
    return
  isSyncingProm.value = true
  if (!(await waitForPendingSaves())) {
    isSyncingProm.value = false
    return
  }
  syncEpicentrMessage.value = ''
  const { data, error } = await supabase.functions.invoke('sync-prom-orders', {
    method: 'POST',
    body: {
      externalId: order.externalId,
      manual: orderSyncSnapshot(orderWithRegistryFinancialsRestored(order)),
    },
  })
  let verificationFailed = false
  if (!error && data?.ok && data.verifyNova && order.remoteId) {
    const check = await supabase.functions.invoke('sync-delivery-tracking', {
      method: 'POST',
      body: { force: true, orderId: order.remoteId },
    })
    verificationFailed = !!check.error || !check.data?.ok || !check.data.checked || !!check.data.failed
  }
  isSyncingProm.value = false
  if (data?.skipped) {
    showSyncError('Пром: сервер пропустил обновление заказа.')
    return
  }
  if (error || !data?.ok) {
    showSyncError(data?.message ?? error?.message ?? 'Не удалось обновить заказ Prom.')
    return
  }
  showSyncMessage(`Заказ № ${order.id} обновлён из Prom.`)
  if (order.remoteId) await refreshRemoteOrders([order.remoteId])
  if (data.itemsProcessed !== false) await refreshLinkedPriceProductKeys()
  reapplyRegistryPreview(isPromRegistryDraft.value, promRegistryEntries.value, applyPromRegistryPreview)
  if (verificationFailed) {
    showSyncError('Пром обновлён. Новая почта не подтвердила статус ТТН. Повторите синхронизацию.')
    return
  }
  showInlineActionNotice(`sync:${order.id}`, 'Синхронизировано')
}

async function syncEpicentrOrder(order: Order) {
  if (
    !supabase ||
    isGuest.value ||
    isSyncingAllPlatforms.value ||
    isSyncingEpicentr.value ||
    order.platform !== 'Эпицентр' ||
    !order.externalId
  )
    return
  isSyncingEpicentr.value = true
  if (!(await waitForPendingSaves())) {
    isSyncingEpicentr.value = false
    return
  }
  syncEpicentrMessage.value = ''
  const { data, error } = await supabase.functions.invoke('sync-epicentr-orders', {
    method: 'POST',
    body: {
      externalId: order.externalId,
      manual: orderSyncSnapshot(orderWithRegistryFinancialsRestored(order)),
    },
  })
  isSyncingEpicentr.value = false
  if (data?.skipped) {
    showSyncError('Эпицентр: сервер пропустил обновление заказа.')
    return
  }
  if (error || !data?.ok) {
    showSyncError(data?.message ?? error?.message ?? 'Не удалось обновить заказ Эпицентра.')
    return
  }
  showSyncMessage(`Заказ № ${order.id} обновлён из Эпицентра.`)
  await refreshOrdersAfterMarketplaceSync(data)
  showInlineActionNotice(`sync:${order.id}`, 'Синхронизировано')
}

function orderSyncSnapshot(order: Order) {
  return {
    acquiring: order.acquiring,
    acquiringPercent: order.acquiringPercent ?? null,
    items: order.products.map((product) => ({
      name: product.name,
      size: product.size,
      cost: product.cost,
      costUsd: product.costUsd ?? 0,
      marketplaceProductKey: product.marketplaceProductKey,
      costManual: product.costManual ?? false,
      priceItemId: product.priceItemId,
      royaltyPercent: product.royaltyPercent ?? null,
      royaltyAmount: product.royaltyAmount ?? null,
      royaltyManual: product.royaltyManual ?? false,
    })),
  }
}

async function refreshOrdersAfterMarketplaceSync(data: { changedOrderIds?: unknown }) {
  const ids = Array.isArray(data.changedOrderIds)
    ? data.changedOrderIds.filter((id): id is string => typeof id === 'string')
    : null
  if (ids === null || !ids.length) await reconcileRemoteOrders(true)
  else await refreshRemoteOrders(ids)
  await refreshLinkedPriceProductKeys()
  reapplyRegistryPreview(
    isPromRegistryDraft.value,
    promRegistryEntries.value,
    applyPromRegistryPreview,
  )
}

function scheduleTargetedOrdersRefresh(delay = 750) {
  if (realtimeRefreshTimer) window.clearTimeout(realtimeRefreshTimer)
  realtimeRefreshTimer = window.setTimeout(() => {
    realtimeRefreshTimer = undefined
    const ids = [...pendingRemoteOrderIds]
    pendingRemoteOrderIds.clear()
    void refreshRemoteOrders(ids)
  }, delay)
}

function queueRemoteOrderRefresh(remoteId: string | undefined) {
  if (!remoteId) return
  pendingRemoteOrderIds.add(remoteId)
  scheduleTargetedOrdersRefresh()
}

function removeRemoteOrder(remoteId: string | undefined) {
  if (!remoteId) return
  const removed = orders.value.find((order) => order.remoteId === remoteId)
  if (removed && user.value && !isGuest.value) sheetSync.remove(user.value.id, removed)
  orders.value = orders.value.filter((order) => order.remoteId !== remoteId)
  unregisterRemoteOrder(remoteId)
  reconcileLabelReminders()
  persistRemoteOrdersSessionCache()
}

function scheduleReconciliation(delay = 750, force = false) {
  if (!force && Date.now() - lastReconciliationAt < 60_000) return
  if (reconciliationTimer) window.clearTimeout(reconciliationTimer)
  reconciliationTimer = window.setTimeout(() => {
    reconciliationTimer = undefined
    void reconcileRemoteOrders(force)
  }, delay)
}

function realtimeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return ''
}

function realtimeAuthFailure(message: string): boolean {
  return /(?:401|jwt|token|auth|unauthor|expired)/i.test(message)
}

function scheduleRealtimeReconnect(delay?: number) {
  if (
    !supabase ||
    !isAutomaticOrdersRefreshActive ||
    isRealtimeRestarting ||
    realtimeReconnectTimer
  )
    return
  const reconnectDelay =
    delay ??
    realtimeReconnectDelays[
      Math.min(realtimeReconnectAttempt, realtimeReconnectDelays.length - 1)
    ] ??
    30_000
  if (delay === undefined) realtimeReconnectAttempt += 1
  realtimeReconnectTimer = window.setTimeout(() => {
    realtimeReconnectTimer = undefined
    void restartAutomaticOrdersRefresh()
  }, reconnectDelay)
}

async function restartAutomaticOrdersRefresh() {
  if (!supabase || !isAutomaticOrdersRefreshActive || isRealtimeRestarting) return
  isRealtimeRestarting = true
  const channel = ordersRealtimeChannel
  ordersRealtimeChannel = undefined
  try {
    if (realtimeAuthFailure(realtimeStatusDetail.value)) {
      try {
        const { error } = await supabase.auth.refreshSession()
        if (error) realtimeStatusDetail.value = error.message
      } catch (error) {
        const message = realtimeErrorMessage(error)
        if (message) realtimeStatusDetail.value = message
      }
    }
    try {
      await supabase.realtime.setAuth()
    } catch (error) {
      const message = realtimeErrorMessage(error)
      if (message) realtimeStatusDetail.value = message
    }
    if (channel) {
      try {
        await supabase.removeChannel(channel)
      } catch (error) {
        const message = realtimeErrorMessage(error)
        if (message) realtimeStatusDetail.value = message
      }
    }
  } finally {
    isRealtimeRestarting = false
  }
  if (isAutomaticOrdersRefreshActive) startAutomaticOrdersRefresh()
}

function handleOrdersVisibilityChange() {
  if (documentVisibility.value !== 'visible') return
  checkLabelReminderThresholds()
  void reconcileRemoteOrders(true)
  bankingMonitor.handleVisibilityChange()
  if (!ordersRealtimeSubscribed.value) scheduleRealtimeReconnect(0)
}

function handleBrowserOnline() {
  if (!isOnline.value) return
  void reconcileRemoteOrders(true)
  bankingMonitor.handleOnline()
  if (!ordersRealtimeSubscribed.value) scheduleRealtimeReconnect(0)
}

function handleOrdersRealtimeStatus(status: string, error: unknown) {
  if (status === 'SUBSCRIBED') {
    ordersRealtimeSubscribed.value = true
    startupCacheReconciliationPending = false
    realtimeReconnectAttempt = 0
    realtimeStatusDetail.value = ''
    if (realtimeReconnectTimer) {
      window.clearTimeout(realtimeReconnectTimer)
      realtimeReconnectTimer = undefined
    }
    scheduleReconciliation(0, true)
    return
  }
  if (status !== 'CHANNEL_ERROR' && status !== 'TIMED_OUT' && status !== 'CLOSED') return

  ordersRealtimeSubscribed.value = false
  realtimeStatusDetail.value = realtimeErrorMessage(error) || status
  if (startupCacheReconciliationPending) {
    startupCacheReconciliationPending = false
    scheduleReconciliation(0, true)
  }
  scheduleRealtimeReconnect()
}

function startAutomaticOrdersRefresh() {
  if (!supabase || ordersRealtimeChannel) return
  isAutomaticOrdersRefreshActive = true
  ordersRealtimeSubscribed.value = false
  void supabase.realtime.setAuth().catch((error) => {
    const message = realtimeErrorMessage(error)
    if (message) realtimeStatusDetail.value = message
  })
  ordersRealtimeChannel = supabase
    .channel('crm:orders', { config: { private: true } })
    .on('broadcast', { event: 'order_changed' }, ({ payload }) => {
      const event = payload as { order_id?: string; operation?: string }
      if (!event.order_id) return
      if (event.operation === 'DELETE') removeRemoteOrder(event.order_id)
      else {
        queueRemoteOrderRefresh(event.order_id)
      }
    })
    .subscribe((status, error) => handleOrdersRealtimeStatus(status, error))
}

function sortOrders() {
  orders.value.sort(
    (left, right) =>
      orderDateTime(right) - orderDateTime(left) ||
      (right.orderNumber ?? 0) - (left.orderNumber ?? 0),
  )
}

function mapRemoteOrders(
  remoteOrders: Array<Record<string, unknown>>,
  orderItemReturns: OrderItemReturnRow[] | null,
) {
  if (remoteOrders) {
    const returnedItemsByKey = new Map(
      (orderItemReturns ?? []).map((item) => [`${item.order_id}:${item.item_position}`, item]),
    )
    return remoteOrders.map((row) => {
      const items = row.crm_order_items as Array<Record<string, unknown>>
      return {
        id: (row.order_label as string | null) ?? String(row.order_number),
        orderNumber: Number(row.order_number),
        displayNumber: (row.order_label as string | null) ?? undefined,
        remoteId: row.id as string,
        externalId: (row.external_id as string | null) ?? undefined,
        date: displayOrderDate(row.order_date as string),
        time: (row.order_time as string | null) ?? undefined,
        customer: row.customer as string,
        phone: row.phone as string,
        customerEmail: (row.customer_email as string | null) ?? undefined,
        customerComment: (row.customer_comment as string | null) ?? undefined,
        internalComment: (row.internal_comment as string | null) ?? undefined,
        platform: row.platform as Platform,
        status: row.status as string,
        excelCopied: row.excel_copied === true,
        promCompletionDismissedAt: (row.prom_completion_dismissed_at as string | null) ?? undefined,
        shipping: Number(row.shipping),
        paymentAmount: Number((row.delivery as Delivery).paymentAmount ?? 0),
        acquiring: Number(row.acquiring),
        acquiringPercent:
          row.acquiring_percent === null ? undefined : Number(row.acquiring_percent),
        extraExpenses: Number(row.extra_expenses ?? 0),
        delivery: row.delivery as Delivery,
        products: items
          .sort((a, b) => Number(a.position) - Number(b.position))
          .map((item) => {
            const returnedItem = returnedItemsByKey.get(`${row.id}:${item.position}`)
            return {
              id: item.id as string,
              position: Number(item.position),
              name: item.product_name as string,
              size: (item.size as string | null) ?? '',
              imageUrl: (item.image_url as string | null) ?? undefined,
              quantity: Number(item.quantity),
              price: Number(item.price),
              cost: Number(item.cost),
              costUsd: Number(item.cost_usd ?? 0),
              marketplaceProductKey: (item.marketplace_product_key as string | null) ?? undefined,
              costManual: item.cost_manual === true,
              priceItemId: (item.price_item_id as string | null) ?? undefined,
              royaltyPercent:
                item.royalty_percent === null ? undefined : Number(item.royalty_percent),
              royaltyAmount: item.royalty_amount === null ? undefined : Number(item.royalty_amount),
              royaltyManual: item.royalty_manual === true,
              returnedQuantity: Number(returnedItem?.returned_quantity ?? 0),
              returnedAt: returnedItem?.returned_at ?? undefined,
            }
          }),
      } satisfies Order
    })
  }
  return []
}

function markRemoteOrderLocallyChanged(remoteId: string | undefined) {
  if (!remoteId) return
  localRemoteOrderRevisions.set(remoteId, (localRemoteOrderRevisions.get(remoteId) ?? 0) + 1)
}

function remoteOrderLocalRevision(remoteId: string) {
  return localRemoteOrderRevisions.get(remoteId) ?? 0
}

function focusedOrderCellOrder() {
  const activeElement = document.activeElement
  if (
    !(activeElement instanceof HTMLInputElement) &&
    !(activeElement instanceof HTMLTextAreaElement)
  )
    return undefined
  if (!activeElement.classList.contains('order-cell-edit')) return undefined
  const orderCard = activeElement.closest<HTMLElement>('[data-order-id]')
  if (!orderCard) return undefined
  return orders.value.find((order) => String(order.id) === orderCard.dataset.orderId)
}

function isRemoteOrderLocallyBusy(remoteId: string) {
  if (pendingLocalOrderSaves.has(remoteId)) return true
  if (editingOrderCell.value && orderFromEditKey(editingOrderCell.value)?.remoteId === remoteId)
    return true
  return focusedOrderCellOrder()?.remoteId === remoteId
}

async function refreshRemoteOrders(
  remoteIds: string[],
  signal?: AbortSignal,
  preserveMissing = false,
): Promise<boolean> {
  if (!supabase) return false
  if (!remoteIds.length) return true
  const uniqueRemoteIds = [...new Set(remoteIds)]
  const refreshableIds = uniqueRemoteIds.filter((remoteId) => {
    if (!isRemoteOrderLocallyBusy(remoteId)) return true
    deferredRemoteOrderIds.add(remoteId)
    return false
  })
  const initiallyRefreshableAllRequestedOrders = refreshableIds.length === uniqueRemoteIds.length
  if (!refreshableIds.length) return false
  const refreshRevisions = new Map(
    refreshableIds.map((remoteId) => [remoteId, remoteOrderLocalRevision(remoteId)]),
  )
  const remoteOrders: Array<Record<string, unknown>> = []
  const orderItemReturns: OrderItemReturnRow[] = []
  for (const remoteIdBatch of chunks(refreshableIds, targetedOrdersBatchSize)) {
    if (signal?.aborted) return false
    const ordersQuery = supabase
      .from('crm_orders')
      .select('*, crm_order_items(*)')
      .in('id', remoteIdBatch)
    const { data: orderRows, error: ordersError } = await (signal
      ? ordersQuery.abortSignal(signal)
      : ordersQuery)
    if (ordersError || !orderRows) {
      console.error('Не удалось обновить изменённые заказы CRM:', ordersError)
      return false
    }
    remoteOrders.push(...(orderRows as Array<Record<string, unknown>>))

    if (signal?.aborted) return false
    const returnsQuery = supabase
      .from('crm_order_item_returns')
      .select('order_id, item_position, product_name, returned_quantity, returned_at')
      .in('order_id', remoteIdBatch)
    const { data: returnRows, error: returnsError } = await (signal
      ? returnsQuery.abortSignal(signal)
      : returnsQuery)
    if (returnsError) {
      console.error('Не удалось обновить возвраты изменённых заказов CRM:', returnsError)
      return false
    }
    orderItemReturns.push(
      ...(returnRows ?? []).map((row) => ({
        order_id: String(row.order_id),
        item_position: Number(row.item_position),
        product_name: String(row.product_name),
        returned_quantity: Number(row.returned_quantity),
        returned_at: row.returned_at === null ? null : String(row.returned_at),
      })),
    )
  }
  if (signal?.aborted) return false
  const applicableIds = new Set(
    refreshableIds.filter((remoteId) => {
      const revisionUnchanged =
        refreshRevisions.get(remoteId) === remoteOrderLocalRevision(remoteId)
      if (revisionUnchanged && !isRemoteOrderLocallyBusy(remoteId)) return true

      if (isRemoteOrderLocallyBusy(remoteId)) deferredRemoteOrderIds.add(remoteId)
      else {
        deferredRemoteOrderIds.delete(remoteId)
        queueRemoteOrderRefresh(remoteId)
      }
      return false
    }),
  )
  const applicableRows = remoteOrders.filter((row) => applicableIds.has(String(row.id)))
  const applicableReturns = orderItemReturns.filter((row) => applicableIds.has(row.order_id))
  const refreshedOrders = mapRemoteOrders(applicableRows, applicableReturns)
  if (signal?.aborted) return false
  queueSheetOrders(refreshedOrders)
  const refreshedIds = new Set(refreshedOrders.map((order) => order.remoteId))
  // The registry readback must never interpret an absent row as deletion.
  const missingInReadback = [...applicableIds].some((remoteId) => !refreshedIds.has(remoteId))
  if (!preserveMissing) {
    for (const remoteId of applicableIds) {
      if (!refreshedIds.has(remoteId)) removeRemoteOrder(remoteId)
    }
  }
  for (const order of refreshedOrders) {
    const index = orders.value.findIndex((item) => item.remoteId === order.remoteId)
    if (index === -1) {
      orders.value.push(order)
      if (hasRemoteOrderBaseline && !knownRemoteOrderIds.has(order.remoteId)) notifyNewOrder(order)
    } else orders.value[index] = order
  }
  registerRefreshedRemoteOrders(
    refreshedOrders.map((order) => ({
      remoteId: order.remoteId,
      orderId: String(order.id),
      platform: order.platform,
    })),
  )
  for (const row of applicableRows) {
    remoteOrderVersions.set(String(row.id), String(row.updated_at))
  }
  if (applicableIds.size) {
    reapplyRegistryPreview(
      isPromRegistryDraft.value,
      promRegistryEntries.value,
      applyPromRegistryPreview,
    )
    sortOrders()
    reconcileLabelReminders()
    persistRemoteOrdersSessionCache()
    void bankBalancesCard.value?.refreshDebt()
  }
  return (
    initiallyRefreshableAllRequestedOrders &&
    applicableIds.size === refreshableIds.length &&
    (!preserveMissing || !missingInReadback)
  )
}

function notifyNewOrder(order: Order) {
  if (!newOrderNotificationsEnabled.value) return
  const toast = {
    id: ++nextNewOrderToastId,
    text: `Новый заказ · ${orderBusinessPlatform(order)} · №${order.displayNumber ?? order.id}`,
  }
  newOrderToasts.value.push(toast)
  playToastSound()
}

function notifyBankPayment(event: BankPaymentEvent) {
  newOrderToasts.value.push({
    id: ++nextNewOrderToastId,
    text: [
      `${event.bank === 'monobank' ? 'Monobank' : 'NovaPay'} · +${formatMoney(event.amount)}`,
      event.payer,
      event.comment || event.description,
    ]
      .filter(
        (value, index, lines) => Boolean(value) && (index === 0 || value !== lines[index - 1]),
      )
      .join('\n'),
  })
  playToastSound(true)
}

function unlockNewOrderSound() {
  if (!window.AudioContext) return
  audioContext ??= new window.AudioContext()
  void audioContext.resume().then(() => {
    if (audioContext?.state !== 'running') return
    stopAudioUnlockListeners.forEach((stop) => stop())
  })
}

async function reconcileRemoteOrders(force = false) {
  if (!supabase || (!force && documentVisibility.value !== 'visible')) return
  if (isReconciliationRunning) {
    reconciliationRequestedWhileRunning = reconciliationRequestedWhileRunning || force
    return
  }
  isReconciliationRunning = true
  try {
    const { rows: remoteOrders, error } = await fetchAllRemoteOrderVersions(supabase)
    if (error || !remoteOrders) {
      console.error('Не удалось сверить изменения заказов CRM:', error)
      return
    }
    const remoteIds = new Set(remoteOrders.map((order) => order.id))
    const deletedRemoteIds = orders.value
      .map((order) => order.remoteId)
      .filter(
        (remoteId): remoteId is string => typeof remoteId === 'string' && !remoteIds.has(remoteId),
      )
    for (const remoteId of deletedRemoteIds) removeRemoteOrder(remoteId)
    const changedIds = remoteOrders
      .filter((order) => remoteOrderVersions.get(String(order.id)) !== String(order.updated_at))
      .map((order) => String(order.id))
    await refreshRemoteOrders(changedIds)
    lastReconciliationAt = Date.now()
  } finally {
    isReconciliationRunning = false
    if (reconciliationRequestedWhileRunning) {
      reconciliationRequestedWhileRunning = false
      scheduleReconciliation(0, true)
    }
  }
}

async function loadRemoteOrders() {
  if (!supabase) return
  const { data: session } = await supabase.auth.getSession()
  if (!session.session) return
  user.value = session.session.user
  const cached = readRemoteOrdersSessionCache(session.session.user.id)
  const initialRevisions = new Map(localRemoteOrderRevisions)
  if (cached?.orders.length) {
    orders.value = cached.orders.slice()
    remoteOrderVersions.clear()
    for (const [id, version] of Object.entries(cached.versions)) remoteOrderVersions.set(id, version)
    sortOrders()
  }
  if ('requestIdleCallback' in window) window.requestIdleCallback(preloadPriorityRoutes, { timeout: 2000 })
  else setTimeout(preloadPriorityRoutes, 0)
  void loadKytUsdRate()
  const { data: rateRows, error: rateError } = await supabase
    .from('crm_currency_rates')
    .select('effective_from, rate')
    .eq('currency', 'USD')
    .order('effective_from', { ascending: false })
  currencyRates.value = (rateError ? [] : (rateRows ?? [])).map((row) => ({
    effective_from: String(row.effective_from),
    rate: Number(row.rate),
  }))
  if (rateError) showSyncError(`Не удалось загрузить историю курса: ${rateError.message}`)
  else if (!currencyRates.value.length)
    showSyncError('История курса USD пуста. Добавьте курс в прайсе.')
  await refreshLinkedPriceProductKeys()

  const { rows: remoteOrders, error: ordersError } = await fetchAllRemoteOrderRows(supabase)
  if (ordersError || !remoteOrders) {
    console.error('Не удалось загрузить заказы CRM:', ordersError)
    return
  }
  const { rows: orderItemReturns, error: returnsError } = await fetchAllOrderItemReturns(supabase)
  if (returnsError || !orderItemReturns) {
    console.error('Не удалось загрузить возвраты заказов CRM:', returnsError)
    return
  }
  if (user.value?.id !== session.session.user.id) return
  if (!remoteOrders.length && !cached) {
    await persistOrders()
    persistRemoteOrdersSessionCache()
    return
  }
  const loaded = mapRemoteOrders(remoteOrders, orderItemReturns)
  const protectedIds = new Set<string>()
  if (cached?.orders.length) {
    const current = new Set(orders.value.map(order => order.remoteId))
    for (const order of [...cached.orders, ...orders.value]) {
      const id = order.remoteId
      if (id && (!current.has(id) || isRemoteOrderLocallyBusy(id) ||
          remoteOrderLocalRevision(id) !== (initialRevisions.get(id) ?? 0))) protectedIds.add(id)
    }
    orders.value = [
      ...loaded.filter(order => !order.remoteId || !protectedIds.has(order.remoteId)),
      ...orders.value.filter(order => !order.remoteId || protectedIds.has(order.remoteId)),
    ]
  } else orders.value = loaded
  releaseOrderCache(orders.value)
  registerRemoteOrders(
    remoteOrders.map((row) => ({
      remoteId: String(row.id),
      orderId: String(row.order_label ?? row.order_number),
      platform: row.platform as Platform,
    })),
  )
  queueSheetOrders(loaded.filter(order => !protectedIds.has(order.remoteId ?? '')))
  remoteOrderVersions.clear()
  for (const row of remoteOrders) {
    if (!protectedIds.has(String(row.id))) remoteOrderVersions.set(String(row.id), String(row.updated_at))
  }
  if (cached) {
    startupCacheReconciliationPending = true
    startAutomaticOrdersRefresh()
  }
  sortOrders()
  persistRemoteOrdersSessionCache()
}

onMounted(async () => {
  watch(documentVisibility, handleOrdersVisibilityChange)
  watch(isOnline, handleBrowserOnline)
  document.addEventListener('pointerdown', dismissNewOrderToastsOnPointerDown, true)
  await loadRemoteOrders()
  initializeLabelReminders()
  labelReminderInterval = window.setInterval(checkLabelReminderThresholds, 15_000)
  startAutomaticOrdersRefresh()
  const returnOrder = typeof route.query.returnOrder === 'string' ? route.query.returnOrder : ''
  const returnSearch = route.query.returnSearch
  const hasManualDraftCheckpoint = Boolean(
    window.sessionStorage.getItem(manualOrderPriceDraftStorageKey),
  )
  const restoreManualDraft =
    (route.query.returnManualDraft === '1' || hasManualDraftCheckpoint) &&
    restoreManualOrderDraftFromPriceSelection()
  if (route.query.returnRegistry === '1') restoreRegistryDraftNavigation()
  if (typeof returnSearch === 'string') searchQuery.value = returnSearch
  // This is a one-time return from the price list, not a permanent open-order state.
  if (
    route.query.returnOrder ||
    route.query.returnSearch ||
    route.query.returnRegistry ||
    route.query.returnManualDraft
  )
    await router.replace({ query: {} })
  if (restoreManualDraft) {
    await nextTick()
    orderDialog.value?.showModal()
  }
  const returnedOrder = orders.value.find((order) => String(order.id) === returnOrder)
  if (returnedOrder) {
    expandedOrderId.value = returnedOrder.id
    await nextTick()
    document.getElementById(`order-${returnOrder}`)?.scrollIntoView({ block: 'center' })
  }
  await bankingMonitor.start()
})

onScopeDispose(() => {
  sheetSync.stop()
  isAutomaticOrdersRefreshActive = false
  ordersRealtimeSubscribed.value = false
  startupCacheReconciliationPending = false
  reconciliationRequestedWhileRunning = false
  if (realtimeRefreshTimer) window.clearTimeout(realtimeRefreshTimer)
  if (realtimeReconnectTimer) window.clearTimeout(realtimeReconnectTimer)
  if (reconciliationTimer) window.clearTimeout(reconciliationTimer)
  if (labelReminderInterval) window.clearInterval(labelReminderInterval)
  document.removeEventListener('pointerdown', dismissNewOrderToastsOnPointerDown, true)
  if (supabase && ordersRealtimeChannel) void supabase.removeChannel(ordersRealtimeChannel)
  bankingMonitor.stop()
  manualPriceAbortController?.abort()
  if (audioContext) void audioContext.close()
})

function cloneOrder(order: Order) {
  return JSON.parse(JSON.stringify(toRaw(order))) as Order
}

function persistActiveManualOrderDraft() {
  const raw = window.sessionStorage.getItem(manualOrderPriceDraftStorageKey)
  if (!raw) return
  try {
    const state = JSON.parse(raw) as Partial<ManualOrderPriceDraftState>
    if (!state.draft || !Array.isArray(state.draft.products)) return
    window.sessionStorage.setItem(
      manualOrderPriceDraftStorageKey,
      JSON.stringify({
        draft: cloneOrder(orderDraft.value),
        editingId: editingManualOrderId.value,
        productId: typeof state.productId === 'string' ? state.productId : '',
      } satisfies ManualOrderPriceDraftState),
    )
  } catch (error) {
    console.error('Не удалось обновить сохранённый черновик ручного заказа:', error)
  }
}

function cancelOrderDraft() {
  window.sessionStorage.removeItem(manualOrderPriceDraftStorageKey)
  window.sessionStorage.removeItem(manualOrderPriceSelectionStorageKey)
  editingManualOrderId.value = null
  orderDraftError.value = ''
  orderDialog.value?.close()
}

function openNewOrderDialog() {
  if (isGuest.value) return
  editingManualOrderId.value = null
  orderDraftError.value = ''
  orderDraft.value = createOrderDraft()
  window.sessionStorage.setItem(
    manualOrderPriceDraftStorageKey,
    JSON.stringify({
      draft: cloneOrder(orderDraft.value),
      editingId: null,
      productId: '',
    } satisfies ManualOrderPriceDraftState),
  )
  window.sessionStorage.removeItem(manualOrderPriceSelectionStorageKey)
  orderDialog.value?.showModal()
}

function buyerPhoneKey(order: Order) {
  const digits = (order.phone ?? '').replace(/\D/g, '')
  const phone = digits.replace(/^38(?=0\d{9}$)/, '')
  return /^0[1-9]\d{8}$/.test(phone) ? phone : ''
}

const firstPurchaseByPhone = computed(() => {
  const first = new Map<string, number>()
  for (const order of orders.value) {
    const phone = buyerPhoneKey(order)
    if (!phone || !order.products.some((item) => getRemainingQuantity(item) > 0)) continue
    const tracking = order.delivery.trackingNormalizedStatus?.trim().toLowerCase()
    if (tracking === 'deleted' || tracking === 'cancelled' || isCancelledOrReturned(order)) continue
    const tone = orderStatusTone(order)
    if (tone === 'red') continue
    if (tone !== 'orange' && tracking !== 'delivered') continue
    const date = orderDateTime(order)
    if (date < (first.get(phone) ?? Infinity)) first.set(phone, date)
  }
  return first
})

function isRepeatOrder(order: Order) {
  const first = firstPurchaseByPhone.value.get(buyerPhoneKey(order))
  return first !== undefined && first < orderDateTime(order)
}

function openRepeatOrderDialog(source: Order) {
  if (isGuest.value) return
  const draft = createOrderDraft()
  orderDraft.value = {
    ...draft,
    customer: source.customer,
    phone: source.phone,
    customerEmail: source.customerEmail,
    products: source.products.length
      ? source.products.map((product) => ({
          id: crypto.randomUUID(),
          name: product.name,
          size: product.size,
          imageUrl: product.imageUrl,
          quantity: product.quantity,
          price: product.price,
          cost: product.cost,
          costUsd: product.costUsd,
          costManual: product.costManual,
          priceItemId: product.priceItemId,
        }))
      : draft.products,
    delivery: {
      ...draft.delivery,
      carrier: source.delivery.carrier,
      recipient: source.delivery.recipient,
      recipientPhone: source.delivery.recipientPhone,
      city: source.delivery.city,
      address: source.delivery.address,
    },
  }
  repriceOrderDraft()
  editingManualOrderId.value = null
  orderDraftError.value = ''
  window.sessionStorage.setItem(
    manualOrderPriceDraftStorageKey,
    JSON.stringify({
      draft: cloneOrder(orderDraft.value),
      editingId: null,
      productId: '',
    } satisfies ManualOrderPriceDraftState),
  )
  window.sessionStorage.removeItem(manualOrderPriceSelectionStorageKey)
  orderDialog.value?.showModal()
}

function openEditOrderDialog(order: Order) {
  if (isGuest.value || order.externalId) return
  editingManualOrderId.value = order.remoteId ?? order.id
  orderDraftError.value = ''
  orderDraft.value = cloneOrder(order)
  orderDialog.value?.showModal()
}

function addProduct() {
  if (isGuest.value) return
  orderDraft.value.products.push(createProduct())
}

function removeProduct(productId: string) {
  if (isGuest.value) return
  if (orderDraft.value.products.length > 1) {
    orderDraft.value.products = orderDraft.value.products.filter(
      (product) => product.id !== productId,
    )
  }
}

function closeManualPricePicker() {
  manualPriceAbortController?.abort()
  manualPriceAbortController = null
  isLoadingManualPrices.value = false
  manualPriceProductId.value = null
  pricePickerDialog.value?.close()
}

async function openDraftPricePicker(product: OrderProduct) {
  if (isGuest.value || !supabase || !user.value || !pricePickerDialog.value) return
  manualPriceProductId.value = product.id
  manualPriceSearch.value = ''
  manualPriceError.value = ''
  manualPriceItems.value = []
  isLoadingManualPrices.value = true
  const controller = new AbortController()
  manualPriceAbortController?.abort()
  manualPriceAbortController = controller
  pricePickerDialog.value.showModal()

  try {
    const { data, error } = await supabase
      .from('crm_price_items')
      .select('id, kind, name, usd, cost_uah')
      .order('position')
      .abortSignal(controller.signal)
    if (controller.signal.aborted) return
    if (error) throw new Error(error.message)
    manualPriceItems.value = (data ?? [])
      .filter((row) => row.kind !== 'group')
      .map((row) => ({
        id: String(row.id),
        name: String(row.name ?? ''),
        usd: row.usd === null ? null : Number(row.usd),
        costUah: row.cost_uah === null ? null : Number(row.cost_uah),
      }))
  } catch (error) {
    if (!controller.signal.aborted) {
      manualPriceError.value = `Не удалось загрузить цены: ${
        error instanceof Error ? error.message : String(error)
      }`
    }
  } finally {
    if (manualPriceAbortController === controller) {
      manualPriceAbortController = null
      isLoadingManualPrices.value = false
    }
  }
}

function selectManualPriceItem(item: ManualPriceItem) {
  const product = orderDraft.value.products.find((value) => value.id === manualPriceProductId.value)
  if (!product) {
    manualPriceError.value = 'Не удалось найти товар в черновике заказа.'
    return
  }

  const costUsd = Number(item.usd ?? 0)
  const costUah = Number(item.costUah ?? 0)
  product.name = item.name.trim() || product.name
  product.priceItemId = item.id
  product.costUsd = Number.isFinite(costUsd) ? costUsd : 0
  if (costUsd > 0) {
    const rate = usdRateForOrderDate(orderDraft.value.date)
    if (rate > 0) product.cost = costUsd * rate
    else {
      product.cost = 0
      orderDraftError.value = 'Нет курса USD на дату заказа. Добавьте курс в прайсе.'
    }
  } else product.cost = Number.isFinite(costUah) ? costUah : 0
  product.costManual = false
  closeManualPricePicker()
}

function restoreManualOrderDraftFromPriceSelection() {
  const rawDraft = window.sessionStorage.getItem(manualOrderPriceDraftStorageKey)
  if (!rawDraft) return false
  try {
    const state = JSON.parse(rawDraft) as Partial<ManualOrderPriceDraftState>
    if (!state.draft || !Array.isArray(state.draft.products)) return false
    orderDraft.value = state.draft
    editingManualOrderId.value = state.editingId ?? null
    orderDraftError.value = ''

    const rawSelection = window.sessionStorage.getItem(manualOrderPriceSelectionStorageKey)
    if (rawSelection) {
      const selection = JSON.parse(rawSelection) as Partial<ManualOrderPriceSelection>
      const productId = selection.productId || state.productId
      const product = orderDraft.value.products.find((item) => item.id === productId)
      if (product && selection.priceItemId) {
        const costUsd = Number(selection.costUsd ?? 0)
        const costUah = Number(selection.costUah ?? 0)
        product.name = selection.name?.trim() || product.name
        product.priceItemId = selection.priceItemId
        if (Number.isFinite(costUsd)) product.costUsd = costUsd
        if (costUsd > 0) {
          const rate = usdRateForOrderDate(orderDraft.value.date)
          if (rate > 0) product.cost = costUsd * rate
          else orderDraftError.value = 'Нет курса USD на дату заказа. Добавьте курс в прайсе.'
        } else if (Number.isFinite(costUah)) product.cost = costUah
        product.costManual = false
      }
    }
    return true
  } catch (error) {
    console.error('Не удалось восстановить ручной заказ после выбора цены:', error)
    return false
  } finally {
    window.sessionStorage.removeItem(manualOrderPriceSelectionStorageKey)
  }
}

function updateDraftPlatform() {
  const statuses = statusOptions[orderDraft.value.platform]
  if (!statuses.includes(orderDraft.value.status)) {
    orderDraft.value.status = statuses[0] ?? ''
  }
}

function normalizedOrderDraft() {
  const draft = cloneOrder(orderDraft.value)
  draft.date = displayOrderDate(draft.date)
  draft.customer = draft.customer.trim()
  draft.phone = draft.phone.trim()
  draft.delivery.recipient = draft.delivery.recipient.trim() || draft.customer
  draft.delivery.recipientPhone = draft.delivery.recipientPhone.trim() || draft.phone
  draft.products = draft.products.map((product) => ({
    ...product,
    name: product.name.trim(),
    size: product.size.trim(),
  }))
  return draft
}

function validateOrderDraft(order: Order) {
  if (!order.customer) return 'Укажите покупателя.'
  if (!order.phone) return 'Укажите телефон покупателя.'
  if (!order.date) return 'Укажите дату заказа.'
  if (!order.delivery.paymentMethod?.trim()) return 'Выберите способ оплаты.'
  if (!order.products.length) return 'Добавьте хотя бы один товар.'
  if (order.products.some((product) => !product.name)) return 'Укажите название каждого товара.'
  if (order.products.some((product) => !Number.isInteger(product.quantity) || product.quantity < 1))
    return 'Количество товара должно быть целым числом не меньше 1.'
  if (order.products.some((product) => !Number.isFinite(product.price) || product.price < 0))
    return 'Цена товара должна быть числом не меньше 0.'
  if (order.products.some((product) => !Number.isFinite(product.cost) || product.cost < 0))
    return 'Себестоимость товара должна быть числом не меньше 0.'
  return ''
}

function normalizedShipmentValue(value: string) {
  return value.replace(/\s/g, '').toLowerCase()
}

function normalizedDeliveryAddress(city: string, address: string) {
  return [city, address].filter(Boolean).join(', ').trim().replace(/\s+/g, ' ').toLowerCase()
}

function addUniqueLegacyValue(values: string[] | undefined, value: string) {
  const normalized = value.trim().replace(/\s+/g, ' ').toLowerCase()
  if (!normalized) return values ?? []
  const result = values ? [...values] : []
  if (!result.some((item) => item.trim().replace(/\s+/g, ' ').toLowerCase() === normalized))
    result.push(value)
  return result
}

function shipmentHistoryIdentity(entry: ShipmentHistoryEntry) {
  return normalizedShipmentValue(entry.ttn)
}

function shipmentHistoryRelationPriority(relation: ShipmentRelation) {
  const priority: Record<ShipmentRelation, number> = {
    original: 5,
    redirect: 4,
    return: 4,
    replacement: 3,
    unknown: 1,
  }
  return priority[relation]
}

function mergeShipmentHistoryEntry(
  current: ShipmentHistoryEntry,
  incoming: ShipmentHistoryEntry,
): ShipmentHistoryEntry {
  const incomingIsPreferred =
    shipmentHistoryRelationPriority(incoming.relation) >
    shipmentHistoryRelationPriority(current.relation)
  const preferred = incomingIsPreferred ? incoming : current
  const fallback = incomingIsPreferred ? current : incoming
  return {
    ...fallback,
    ...preferred,
    firstSeenAt: current.firstSeenAt || incoming.firstSeenAt,
    lastSeenAt: incoming.lastSeenAt || current.lastSeenAt,
  }
}

function appendShipmentHistory(
  history: ShipmentHistoryEntry[],
  entry: ShipmentHistoryEntry,
): ShipmentHistoryEntry[] {
  if (!entry.ttn.trim()) return history
  const identity = shipmentHistoryIdentity(entry)
  const index = history.findIndex((item) => shipmentHistoryIdentity(item) === identity)
  if (index < 0) return [...history, entry]
  const next = [...history]
  next[index] = mergeShipmentHistoryEntry(history[index]!, entry)
  return next
}

function manualShipmentSnapshot(
  delivery: Delivery,
  relation: ShipmentRelation,
  seenAt: string,
  relatedTtn = '',
): ShipmentHistoryEntry {
  return {
    ttn: delivery.ttn.trim(),
    carrier: delivery.carrier,
    relation,
    ...(relatedTtn ? { relatedTtn } : {}),
    ...(delivery.city.trim() ? { city: delivery.city.trim() } : {}),
    ...(delivery.address.trim() ? { address: delivery.address.trim() } : {}),
    ...(delivery.trackingDestinationBranchNumber
      ? { branchNumber: delivery.trackingDestinationBranchNumber }
      : {}),
    ...(delivery.trackingDestinationLocationCode
      ? { locationCode: delivery.trackingDestinationLocationCode }
      : {}),
    ...(delivery.trackingDestinationPostalCode
      ? { postalCode: delivery.trackingDestinationPostalCode }
      : {}),
    source: 'manual',
    firstSeenAt: seenAt,
    lastSeenAt: seenAt,
  }
}

function clearTrackingSnapshot(delivery: Delivery) {
  for (const key of Object.keys(delivery)) {
    if (key.startsWith('tracking')) delete (delivery as unknown as Record<string, unknown>)[key]
  }
}

function preserveManualDeliveryHistory(draft: Order, previousOrder: Order | null) {
  const seenAt = new Date().toISOString()
  const delivery = draft.delivery
  let history = [...(delivery.shipmentHistory ?? [])]
  if (!previousOrder) {
    if (delivery.ttn.trim()) {
      history = appendShipmentHistory(history, manualShipmentSnapshot(delivery, 'original', seenAt))
      delivery.shipmentHistory = history
    }
    return
  }

  const previous = previousOrder.delivery
  const previousTtn = previous.ttn.trim()
  const nextTtn = delivery.ttn.trim()
  const ttnChanged = normalizedShipmentValue(previousTtn) !== normalizedShipmentValue(nextTtn)
  const addressChanged =
    normalizedDeliveryAddress(previous.city, previous.address) !==
    normalizedDeliveryAddress(delivery.city, delivery.address)
  if (!ttnChanged && !addressChanged) return

  if (previousTtn) {
    const previousHistory = [...history]
      .reverse()
      .find((entry) => normalizedShipmentValue(entry.ttn) === normalizedShipmentValue(previousTtn))
    history = appendShipmentHistory(history, {
      ...manualShipmentSnapshot(
        previous,
        previousHistory?.relation ?? 'original',
        seenAt,
        previousHistory?.relatedTtn,
      ),
      source: previousHistory?.source ?? 'manual',
      firstSeenAt: previousHistory?.firstSeenAt ?? seenAt,
    })
  }

  const previousAddress = [previous.city, previous.address].filter(Boolean).join(', ')
  if (ttnChanged && previousTtn)
    delivery.ttnHistory = addUniqueLegacyValue(delivery.ttnHistory, previousTtn)
  if ((ttnChanged || addressChanged) && previousAddress)
    delivery.addressHistory = addUniqueLegacyValue(delivery.addressHistory, previousAddress)

  if (ttnChanged) clearTrackingSnapshot(delivery)
  if (nextTtn) {
    history = appendShipmentHistory(
      history,
      manualShipmentSnapshot(
        delivery,
        ttnChanged ? 'replacement' : 'unknown',
        seenAt,
        ttnChanged ? previousTtn : '',
      ),
    )
  }
  delivery.shipmentHistory = history
}

async function saveOrderDraft() {
  if (isGuest.value) {
    orderDraftError.value = 'Для сохранения заказа войдите в учётную запись с правом редактирования.'
    return
  }
  if (isSavingOrderDraft.value) return
  if (
    orderDraft.value.products.some((product) => (product.costUsd ?? 0) > 0) &&
    usdRateForOrderDate(orderDraft.value.date) <= 0
  ) {
    orderDraftError.value = 'Нет курса USD на дату заказа. Добавьте курс в прайсе.'
    return
  }

  isSavingOrderDraft.value = true
  orderDraftError.value = ''
  const editingId = editingManualOrderId.value
  let draft: Order | null = null
  let existingIndex = -1
  let previousOrder: Order | null = null

  try {
    draft = normalizedOrderDraft()
    const validationError = validateOrderDraft(draft)
    if (validationError) {
      orderDraftError.value = validationError
      return
    }

    existingIndex =
      editingId === null
        ? -1
        : orders.value.findIndex((order) => (order.remoteId ?? order.id) === editingId)
    const existingOrder = existingIndex >= 0 ? orders.value[existingIndex] : undefined
    previousOrder = existingOrder ? cloneOrder(existingOrder) : null
    preserveManualDeliveryHistory(draft, previousOrder)

    if (editingId !== null) {
      if (existingIndex < 0 || !previousOrder) throw new Error('Редактируемый заказ не найден.')
      if (previousOrder.externalId)
        throw new Error('Заказ маркетплейса нельзя редактировать вручную.')
      draft.remoteId = previousOrder.remoteId
      draft.externalId = previousOrder.externalId
      orders.value.splice(existingIndex, 1, draft)
      sortOrders()
      await persistOrders(draft)
    } else {
      orders.value.unshift(draft)
      await persistOrders(draft)
    }
    window.sessionStorage.removeItem(manualOrderPriceDraftStorageKey)
    window.sessionStorage.removeItem(manualOrderPriceSelectionStorageKey)
    editingManualOrderId.value = null
    orderDialog.value?.close()
  } catch (error) {
    if (editingId !== null && previousOrder) {
      const rollbackIndex = orders.value.findIndex(
        (order) => (order.remoteId ?? order.id) === editingId,
      )
      if (rollbackIndex >= 0) orders.value.splice(rollbackIndex, 1, previousOrder)
      sortOrders()
    } else if (draft) {
      const rollbackIndex = orders.value.indexOf(draft)
      if (rollbackIndex >= 0) orders.value.splice(rollbackIndex, 1)
    }
    orderDraftError.value = error instanceof Error ? error.message : 'Не удалось сохранить заказ.'
    cacheDemoOrders()
  } finally {
    isSavingOrderDraft.value = false
  }
}

function updateOrderStatus(order: Order, status: string) {
  if (isGuest.value) return
  order.status = status
  persistOrders(order)
}

function toggleOrder(orderId: string | number) {
  if (isPromRegistryDraft.value) {
    const isOpening = !expandedRegistryOrderIds.value.includes(orderId)
    expandedRegistryOrderIds.value = isOpening
      ? [...expandedRegistryOrderIds.value, orderId]
      : expandedRegistryOrderIds.value.filter((id) => id !== orderId)
    return
  }
  expandedOrderId.value = expandedOrderId.value === orderId ? null : orderId
}

function isOrderExpanded(order: Order) {
  return (
    expandedOrderId.value === order.id ||
    (isPromRegistryDraft.value && expandedRegistryOrderIds.value.includes(order.id))
  )
}

const failedComments = ref<Record<string, string>>({})
const commentSaves = new Map<string, symbol>()

function isInternalCommentVisible(order: Order) {
  return commentEditorOrderId.value === order.id || Boolean(order.internalComment?.trim()) ||
    failedComments.value[internalCommentKey(order)] !== undefined
}

function toggleInternalComment(order: Order) {
  if (isGuest.value) return
  if (order.internalComment?.trim()) {
    commentEditorOrderId.value = order.id
    return
  }
  commentEditorOrderId.value = commentEditorOrderId.value === order.id ? null : order.id
}

function internalCommentKey(order: Order) {
  return String(order.id)
}

function internalCommentValue(order: Order) {
  return editingInternalCommentOrderId.value === order.id
    ? (editingInternalCommentValue.value[internalCommentKey(order)] ?? '')
    : (failedComments.value[internalCommentKey(order)] ?? order.internalComment ?? '')
}

function internalCommentRows(order: Order) {
  const lines = internalCommentValue(order)
    .split('\n')
    .filter((line) => line.trim()).length
  return Math.max(1, lines)
}

function updateInternalCommentDraft(order: Order, event: Event) {
  editingInternalCommentValue.value[internalCommentKey(order)] = (
    event.target as HTMLTextAreaElement
  ).value
}

async function toggleInternalCommentEdit(order: Order) {
  if (isGuest.value) return
  const key = internalCommentKey(order)
  if (editingInternalCommentOrderId.value !== order.id) {
    editingInternalCommentOrderId.value = order.id
    editingInternalCommentValue.value[key] = failedComments.value[key] ?? order.internalComment ?? ''
    await nextTick()
    if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.select()
    return
  }
  await commitInternalComment(order)
}

async function commitInternalComment(order: Order) {
  if (isGuest.value || editingInternalCommentOrderId.value !== order.id) return
  const key = internalCommentKey(order)
  const value = (editingInternalCommentValue.value[key] ?? '').trim()
  editingInternalCommentOrderId.value = null
  delete editingInternalCommentValue.value[key]
  if (value === (order.internalComment ?? '') && failedComments.value[key] === undefined) return
  const token = Symbol()
  commentSaves.set(key, token)
  order.internalComment = value || undefined
  delete failedComments.value[key]
  try {
    if (!supabase || !user.value) throw new Error('Нет подключения к CRM')
    await persistOrders(order)
    if (commentSaves.get(key) === token) showSyncMessage('Комментарий к заказу сохранён.')
  } catch {
    if (commentSaves.get(key) !== token) return
    failedComments.value[key] = value
    showSyncError(`Заказ ${order.id}. Сохранение комментария не подтверждено. Повторите отправку.`)
  } finally {
    if (commentSaves.get(key) === token) commentSaves.delete(key)
  }
}

async function deleteOrder(order: Order) {
  if (isGuest.value || deletingOrderId.value !== null) return
  const preventReimport =
    Boolean(order.externalId) &&
    (order.platform === 'Каста' || order.platform === 'Пром' || order.platform === 'Эпицентр')
  const confirmation = preventReimport
    ? `Удалить заказ № ${order.id} из CRM вместе со всеми позициями? Заказ на площадке останется без изменений, повторный импорт в CRM будет заблокирован.`
    : `Удалить заказ № ${order.id} из CRM вместе со всеми позициями?`
  if (!window.confirm(confirmation)) return
  deletingOrderId.value = order.id
  await persistenceQueue
  if (preventReimport && order.externalId) {
    if (!supabase) {
      window.alert('Не удалось сохранить запрет повторного импорта заказа.')
      deletingOrderId.value = null
      return
    }
    const { error: tombstoneError } = await supabase.from('crm_deleted_marketplace_orders').upsert(
      {
        platform: order.platform,
        external_id: order.externalId,
        order_label: order.displayNumber ?? String(order.id),
      },
      { onConflict: 'platform,external_id' },
    )
    if (tombstoneError) {
      window.alert(
        `Не удалось сохранить запрет повторного импорта заказа: ${tombstoneError.message}`,
      )
      deletingOrderId.value = null
      return
    }
  }
  if (supabase && order.remoteId) {
    const { error: itemsError } = await supabase
      .from('crm_order_items')
      .delete()
      .eq('order_id', order.remoteId)
    const { error: orderError } = itemsError
      ? { error: itemsError }
      : await supabase.from('crm_orders').delete().eq('id', order.remoteId).select('id').single()
    if (orderError) {
      window.alert(`Не удалось удалить заказ: ${orderError.message}`)
      deletingOrderId.value = null
      return
    }
  }
  if (user.value) sheetSync.remove(user.value.id, order)
  orders.value = orders.value.filter((item) => item.id !== order.id)
  cacheDemoOrders()
  persistRemoteOrdersSessionCache()
  expandedOrderId.value = null
  deletingOrderId.value = null
  void bankBalancesCard.value?.refreshDebt()
}

function platformClass(platform: Platform) {
  return {
    'text-blue-700': platform === 'Пром',
    'text-orange-600': platform === 'Каста',
    'text-emerald-700': platform === 'Эпицентр',
  }
}

function displayOrderStatus(status: string) {
  const names: Record<string, string> = {
    pending: 'Новий',
    completed: 'Завершено',
    cancelled: 'Скасовано',
    received: 'Принято',
    delivered: 'Виконано',
    new: 'Новий',
    confirmed_by_seller: 'Підтверджено продавцем',
    confirmed_by_merchant: 'Підтверджено продавцем',
    confirmed: 'Підтверджено',
    sent: 'Відправлено',
    ready_for_pickup: 'Готово до видачі',
    finished: 'Завершено',
    closed: 'Закрито',
    canceled: 'Скасовано',
    returned: 'Повернено',
    return_request: 'Запит на повернення',
    canceled_by_seller: 'Скасовано продавцем',
    canceled_by_merchant: 'Скасовано продавцем',
  }
  return names[status.toLowerCase()] ?? status
}

function displayDeliveryStatus(status: string) {
  const normalized = status
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  const names: Record<string, string> = {
    initial: 'Заплановано',
    created: 'Запланировано',
    registered: 'Запланировано',
    planned: 'Запланировано',
    scheduled: 'Запланировано',
    pending: 'Запланировано',
    accepted: 'Готовится к отправке',
    confirmed: 'Готовится к отправке',
    processing: 'Готовится к отправке',
    ready_to_ship: 'Готовится к отправке',
    ready_for_shipment: 'Готовится к отправке',
    accepted_by_carrier: 'Отправлено',
    dispatched: 'Отправлено',
    sent: 'Отправлено',
    received: 'Получено',
    delivered: 'Получено',
    completed: 'Получено',
    in_transit: 'В дороге',
    in_delivery: 'В дороге',
    on_the_way: 'На шляху до одержувача',
    shipped: 'Отправлено',
    arrived: 'Готово к выдаче',
    arrived_at_branch: 'Готово к выдаче',
    at_pickup_point: 'Готово к выдаче',
    ready_for_delivery: 'Готово к выдаче',
    ready_for_pickup: 'Готово к выдаче',
    forwarding: 'Переадресовано',
    returning: 'Возвращается отправителю',
    return_to_sender: 'Возвращается отправителю',
    returned: 'Возвращено',
    canceled: 'Отменено',
    cancelled: 'Отменено',
    delivery_failed: 'Не доставлено',
    failed: 'Не доставлено',
    undelivered: 'Не доставлено',
    expired: 'Срок хранения истёк',
  }
  return (names[normalized] ?? status) || '—'
}

function hasPromOnlinePayment(order: Order) {
  const method = normalizePaymentStatus(order.delivery.paymentMethod)
  return (
    order.platform === 'Пром' &&
    !/^(?:pay_on_delivery|postpayment|cash_on_delivery|cod|наложенн|післяплат|накладен)/.test(method) &&
    (order.delivery.isInstallmentPayment || isPromPaymentMethod(order.delivery.paymentMethod))
  )
}

function hasOnlinePaymentStatus(order: Order) {
  const method = normalizePaymentStatus(order.delivery.paymentMethod)
  return (
    hasPromOnlinePayment(order) ||
    (order.platform === 'Эпицентр' &&
      /^(?:monobank|оплата_через_monobank|оплата_через_монобанк)$/.test(method))
  )
}

function orderPaymentState(order: Order): 'paid' | 'unpaid' | 'error' | null {
  if (!hasOnlinePaymentStatus(order)) return null
  const status = normalizePaymentStatus(order.delivery.paymentStatus)
  if (order.platform === 'Эпицентр' && ['hold_set', 'hold_unset'].includes(status)) return 'paid'
  if (isPaidPaymentStatus(status)) return 'paid'
  if (/^(?:payment_error|failed|declined)$/.test(status) || /(?:помил|ошиб)/i.test(status)) {
    return 'error'
  }
  if (
    /^(?:unpaid|not_paid|pending|payment_waiting|waiting_for_payment|wait_for_payment)$/.test(status) ||
    /(?:не[_ ]оплач|очіку|ожида)/i.test(status)
  )
    return 'unpaid'
  if (!status && isPaid(order)) return 'paid'
  return null
}

function normalizePaymentStatus(status?: string) {
  return (
    status
      ?.trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_') ?? ''
  )
}

function orderPaymentLabel(order: Order) {
  const state = orderPaymentState(order)
  if (state === 'paid') return 'Оплачено'
  if (state === 'unpaid') return 'Не оплачено'
  if (state === 'error') return 'Помилка оплати'
  return hasOnlinePaymentStatus(order) ? 'Статус оплаты неизвестен' : ''
}

function isPaidPaymentStatus(status: string) {
  return /^(?:paid|paid_out|complete|completed|success|successful|settled|approved|оплачено)$/.test(
    status,
  )
}

function trackingUrl(delivery: Delivery) {
  const ttn = delivery.ttn.trim()
  if (!ttn) return ''
  const carrier = delivery.carrier.toLowerCase()
  const encodedTtn = encodeURIComponent(ttn)
  if (
    /^722-\d+$/.test(ttn.replace(/\s/g, '')) ||
    carrier.includes('cvz_epicentr') ||
    carrier.includes('parcel_box_epicentr')
  )
    return `https://ua.meest.com/parcel-track?parcel_number=${encodedTtn}`
  if (carrier.includes('нова') || carrier.includes('nova_poshta'))
    return `https://novaposhta.ua/tracking/${encodeURIComponent(ttn.replace(/\s/g, ''))}/`
  if (carrier.includes('rozetka'))
    return `https://rozetka.delivery/tracking/parcel?parcel_id=${encodedTtn}`
  if (carrier.includes('укр') || carrier.includes('ukrposhta'))
    return `https://track.ukrposhta.ua/?barcode=${encodeURIComponent(ttn.replace(/\s/g, ''))}`
  if (carrier.includes('meest') || carrier.includes('міст'))
    return `https://ua.meest.com/parcel-track?parcel_number=${encodedTtn}`
  return ''
}

function normalizedTtn(value: string) {
  return value.replace(/\s/g, '').toLowerCase()
}

function isReturnArrivedDelivery(delivery: Delivery) {
  if (delivery.trackingReturnArrived === true) return true
  const trackingNormalized = delivery.trackingNormalizedStatus?.trim().toLowerCase() ?? ''
  if (!['delivered', 'returned'].includes(trackingNormalized)) return false
  const currentTtn = normalizedTtn(delivery.ttn)
  if (!currentTtn) return false
  return (delivery.shipmentHistory ?? []).some(
    (entry) => normalizedTtn(entry.ttn) === currentTtn && entry.relation === 'return',
  )
}

function deliveryTtns(delivery: Delivery): string[] {
  const seen = new Set<string>()
  return [
    ...(delivery.ttnHistory ?? []),
    ...(delivery.shipmentHistory ?? []).map((entry) => entry.ttn),
    delivery.ttn,
  ].filter((ttn) => {
    const normalized = ttn.replace(/\s/g, '')
    if (!normalized || seen.has(normalized)) return false
    seen.add(normalized)
    return true
  })
}

function deliveryStatusForOrder(order: Order) {
  const returnStatus = deliveryReturnStatus(
    order.delivery.trackingStatus,
    order.delivery.trackingNormalizedStatus,
    order.delivery.trackingReturnInProgress,
    isReturnArrivedDelivery(order.delivery),
  )
  if (returnStatus) return returnStatus
  if (order.delivery.trackingStatus?.trim())
    return displayDeliveryStatus(order.delivery.trackingStatus)
  // У Эпицентра «Завершено» означает, что отправление получено покупателем.
  // Это правило площадки, поэтому не показываем устаревшее «Запланировано».
  if (order.platform === 'Эпицентр' && displayOrderStatus(order.status) === 'Завершено')
    return 'Получено'
  return displayDeliveryStatus(order.delivery.status)
}

type OrderStatusTone = 'blue' | 'green' | 'orange' | 'red'

function orderStatusTone(order: Order): OrderStatusTone {
  const status = displayOrderStatus(order.status).trim().toLowerCase()
  const trackingNormalized = order.delivery.trackingNormalizedStatus?.trim().toLowerCase() ?? ''
  const trackingStatus = order.delivery.trackingStatus?.trim().toLowerCase() ?? ''
  const deliveryStatus = order.delivery.status?.trim().toLowerCase() ?? ''

  if (
    isReturnArrivedDelivery(order.delivery) ||
    order.delivery.trackingReturnInProgress === true ||
    ['returning', 'returned', 'cancelled'].includes(trackingNormalized) ||
    /скас|отмен|cancel|повер|возврат|return|refund/.test(status) ||
    /возвращ|повер|return|отмен|скас|cancel|відмов.*одерж/.test(trackingStatus) ||
    /возвращ|повер|return|отмен|скас|cancel|відмов.*одерж/.test(deliveryStatus)
  )
    return 'red'

  if (
    (order.platform === 'Пром' && /виконан|заверш|delivered|completed/.test(status)) ||
    (order.platform === 'Эпицентр' && /заверш|закрит|closed|finished|completed/.test(status)) ||
    (['Каста', 'Р/С', 'Сайт'].includes(order.platform) &&
      /закрыт|закрит|closed|finished|completed/.test(status))
  )
    return 'orange'

  const carrierConfirmsDelivery =
    trackingNormalized === 'delivered' ||
    ((!trackingNormalized || trackingNormalized === 'unknown') &&
      /получ|отрим|доставлен|доставлено|вруч|delivered|received/.test(trackingStatus))

  // Prom stays green after carrier delivery until the user confirms completion in Prom.
  if (order.platform !== 'Пром' && carrierConfirmsDelivery) return 'orange'

  const carrierConfirmsShipment =
    ['accepted', 'in_transit', 'forwarding', 'ready_for_pickup', 'delivered'].includes(
      trackingNormalized,
    ) ||
    ((!trackingNormalized || trackingNormalized === 'unknown') &&
      /отправ|відправ|в дорог|в дороз|на пути|на шляху|готов.*выдач|готов.*видач|получ|отрим|достав|вруч|принят.*перевоз|прийнят.*перевіз|змін.*адрес|измен.*адрес|переадрес|forward|accepted|in[_ -]?transit|ready[_ -]?for[_ -]?pickup|delivered|received/.test(
        trackingStatus,
      ))

  if (
    carrierConfirmsShipment ||
    (order.platform === 'Пром' && !trackingNormalized && deliveryStatus === 'on_the_way') ||
    (['Каста', 'Р/С', 'Сайт'].includes(order.platform) && /в дороге/.test(status))
  )
    return 'green'

  return 'blue'
}

function statusBadgeClass(order: Order) {
  switch (orderStatusTone(order)) {
    case 'green':
      return 'bg-green-100 text-green-800'
    case 'orange':
      return 'bg-orange-100 text-orange-800'
    case 'red':
      return 'bg-red-100 text-red-800'
    default:
      return 'bg-blue-100 text-blue-800'
  }
}

function statusSelectClass(order: Order) {
  switch (orderStatusTone(order)) {
    case 'green':
      return 'border-green-300 bg-green-50 text-green-800'
    case 'orange':
      return 'border-orange-300 bg-orange-50 text-orange-800'
    case 'red':
      return 'border-red-300 bg-red-50 text-red-800'
    default:
      return 'border-blue-300 bg-blue-50 text-blue-800'
  }
}

function statusOptionsForOrder(order: Order) {
  const options = statusOptions[order.platform] ?? []
  const currentStatus = displayOrderStatus(order.status)
  return options.includes(currentStatus) ? options : [currentStatus, ...options]
}

function carrierIcon(carrier: string): 'nova' | 'ukr' | 'rozetka' | 'meest' | 'generic' {
  const value = carrier.toLowerCase()
  const normalized = value.trim().replace(/[\s-]+/g, '_')
  if (value.includes('nova') || value.includes('новая') || value.includes('нова пошта'))
    return 'nova'
  if (value.includes('ukr') || value.includes('укр')) return 'ukr'
  if (value.includes('rozetka')) return 'rozetka'
  if (
    value.includes('meest') ||
    value.includes('міст') ||
    /^(?:cvz|pickup_point|collection_point)_epicent(?:e)?r$/.test(normalized) ||
    normalized === 'parcel_box_epicentr'
  )
    return 'meest'
  return 'generic'
}

const novaWaybillOrder = ref<Order | null>(null)
function canCreateNovaWaybill(order: Order) {
  return (
    !isGuest.value &&
    Boolean(order.remoteId) &&
    (order.platform === 'Эпицентр' || !order.externalId) &&
    carrierIcon(order.delivery.carrier) === 'nova' &&
    !order.delivery.ttn.trim() &&
    !isCancelledOrReturned(order) &&
    !/заверш|закр|completed|finished|closed/i.test(order.status)
  )
}
async function openNovaWaybill(order: Order) {
  if (canCreateNovaWaybill(order) && (await waitForPendingSaves())) novaWaybillOrder.value = order
}
async function handleNovaWaybillCreated(ttn: string, epicentrSynced?: boolean, epicentrMessage?: string) {
  const order = novaWaybillOrder.value
  novaWaybillOrder.value = null
  if (!order?.remoteId) return
  order.delivery.ttn = ttn
  if (epicentrSynced) order.delivery.epicentrTtn = ttn
  else if (epicentrSynced === false) order.delivery.epicentrTtn ??= ''
  await refreshRemoteOrders([order.remoteId])
  if (epicentrSynced === false) {
    showSyncError(`ТТН ${ttn} создана и сохранена. Эпицентр: ${epicentrMessage ?? 'Передача не подтверждена.'}`)
    return
  }
  showSyncMessage(epicentrSynced ? `ТТН ${ttn} создана и передана в Эпицентр.` : `ТТН ${ttn} создана.`)
}
const syncingNovaEpicentrOrderId = ref<string | null>(null)
function canSyncNovaEpicentr(order: Order) {
  const ttn = order.delivery.ttn.replace(/\s/g, '')
  return !isGuest.value && Boolean(order.remoteId && order.externalId) &&
    order.platform === 'Эпицентр' && carrierIcon(order.delivery.carrier) === 'nova' &&
    /^\d{14}$/.test(ttn) && order.delivery.epicentrTtn !== undefined && order.delivery.epicentrTtn !== ttn &&
    !isCancelledOrReturned(order) && !/заверш|закр|completed|finished|closed/i.test(order.status)
}
async function syncNovaEpicentr(order: Order) {
  if (!supabase || !order.remoteId || !canSyncNovaEpicentr(order) || syncingNovaEpicentrOrderId.value) return
  syncingNovaEpicentrOrderId.value = order.remoteId
  try {
    if (!(await waitForPendingSaves())) return
    const { data, error } = await supabase.functions.invoke('create-nova-waybill', {
      body: { orderId: order.remoteId, action: 'sync_epicentr' },
    })
    if (error || !data?.ok || !data.epicentrSynced) {
      showSyncError(data?.epicentrMessage ?? data?.message ?? error?.message ?? 'Не удалось передать ТТН.')
      return
    }
    order.delivery.epicentrTtn = data.ttn
    await refreshRemoteOrders([order.remoteId])
    showSyncMessage(`ТТН ${data.ttn} передана в Эпицентр.`)
  } catch (error) {
    showSyncError(error instanceof Error ? error.message : 'Не удалось передать ТТН.')
  } finally {
    syncingNovaEpicentrOrderId.value = null
  }
}

function carrierLogoKind(order: Order) {
  const kind = carrierIcon(order.delivery.carrier)
  const carrier = order.delivery.carrier.toLowerCase()
  const address = order.delivery.address.toLowerCase()
  const isEpicentrDelivery = order.platform === 'Эпицентр'
  const isEpicentrCollectionPoint =
    isEpicentrDelivery && (carrier.includes('cvz') || /центр видачі|центр выдачи/.test(address))
  if (isEpicentrCollectionPoint) return 'meest-epicentr-cvz'
  if (isEpicentrDelivery && (kind === 'meest' || carrier.includes('parcel_box')))
    return 'meest-pachtmate'
  return kind
}

function displayPaymentMethod(method?: string) {
  if (!method) return '—'
  const normalized = method
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  const names: Record<string, string> = {
    monobank: 'Оплата через Монобанк',
    pay_on_delivery: 'Наложенный платёж',
    postpayment: 'Наложенный платёж',
    cash_on_delivery: 'Наложенный платёж',
    cod: 'Наложенный платёж',
    prepayment: 'Предоплата',
    online: 'Онлайн-оплата',
    online_payment: 'Онлайн-оплата',
    card: 'Оплата картой',
    card_payment: 'Оплата картой',
    bnpl: 'Рассрочка',
    оплата_картой: 'Оплата картой',
    оплата_через_monobank: 'Оплата через Монобанк',
    оплата_через_монобанк: 'Оплата через Монобанк',
    cash: 'Наличными',
    invoice: 'Оплата по счёту',
    prom_payment: 'Пром-оплата',
    prom_oplata: 'Пром-оплата',
    prompayment: 'Пром-оплата',
    promoplata: 'Пром-оплата',
  }
  return names[normalized] ?? method
}

function orderHeaderPaymentLabel(order: Order) {
  if (!isDeliveryPaymentPaid(order)) return ''
  const method =
    order.delivery.paymentMethod
      ?.trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_') ?? ''
  if (order.platform === 'Каста' && method === 'bnpl') return 'Рассрочка'
  if (
    order.platform === 'Каста' &&
    /^(?:card|card_payment|online|online_payment|оплата_картой)$/.test(method)
  ) {
    return 'Оплата картой'
  }
  if (
    order.platform === 'Эпицентр' &&
    /^(?:monobank|оплата_через_monobank|оплата_через_монобанк)$/.test(method)
  )
    return 'Оплата Monobank'
  return ''
}

function isPromPaymentMethod(method?: string) {
  const normalized =
    method
      ?.trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, '') ?? ''
  return (
    normalized.includes('промоплат') ||
    normalized.includes('promoplat') ||
    normalized === 'prompayment'
  )
}

function isDeliveryPaymentPaid(order: Order) {
  const status = normalizePaymentStatus(order.delivery.paymentStatus)
  if (order.platform === 'Эпицентр' && hasOnlinePaymentStatus(order)) {
    return orderPaymentState(order) === 'paid'
  }
  if (
    /^(?:unpaid|not_paid|payment_error|failed|declined|pending|waiting_for_payment|wait_for_payment)$/.test(
      status,
    )
  )
    return false
  if (isPaidPaymentStatus(status)) return true
  const method =
    order.delivery.paymentMethod
      ?.trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_') ?? ''
  if (/^(?:pay_on_delivery|postpayment|cash_on_delivery|cod)$/.test(method)) return false
  if (isPromPaymentMethod(order.delivery.paymentMethod)) return isPaid(order)
  return /^(?:monobank|prepayment|online|online_payment|card|card_payment|bnpl|оплата_картой|оплата_через_monobank|оплата_через_монобанк)$/.test(
    method,
  )
}

function shipmentHistoryAddress(entry: ShipmentHistoryEntry) {
  return displayDeliveryAddress(entry.city ?? '', entry.address ?? '')
}

function previousShipmentHistory(delivery: Delivery) {
  const currentTtn = normalizedShipmentValue(delivery.ttn)
  const normalizedHistory = (delivery.shipmentHistory ?? []).reduce(
    (history, entry) => appendShipmentHistory(history, entry),
    [] as ShipmentHistoryEntry[],
  )
  return normalizedHistory
    .filter((entry) => normalizedShipmentValue(entry.ttn) !== currentTtn)
    .reverse()
}

function legacyPreviousTtns(delivery: Delivery) {
  const represented = new Set([
    normalizedShipmentValue(delivery.ttn),
    ...(delivery.shipmentHistory ?? []).map((entry) => normalizedShipmentValue(entry.ttn)),
  ])
  return (delivery.ttnHistory ?? []).filter((ttn) => {
    const normalized = normalizedShipmentValue(ttn)
    return normalized && !represented.has(normalized)
  })
}

function legacyPreviousAddresses(delivery: Delivery) {
  const represented = new Set([
    normalizedDeliveryAddress(delivery.city, delivery.address),
    ...(delivery.shipmentHistory ?? []).map((entry) =>
      normalizedDeliveryAddress(entry.city ?? '', entry.address ?? ''),
    ),
  ])
  return (delivery.addressHistory ?? []).filter((address) => {
    const normalized = address.trim().replace(/\s+/g, ' ').toLowerCase()
    return normalized && !represented.has(normalized)
  })
}

function hasDeliveryHistory(delivery: Delivery) {
  return previousShipmentHistory(delivery).length > 0 || legacyPreviousTtns(delivery).length > 0
}

function deliveryWasRedirected(delivery: Delivery) {
  return (delivery.shipmentHistory ?? []).some((entry) => entry.relation === 'redirect')
}

function shipmentRelationLabel(relation: ShipmentRelation) {
  const labels: Record<ShipmentRelation, string> = {
    original: 'Первоначальная ТТН',
    redirect: 'Переадресация',
    return: 'Возврат',
    replacement: 'Замена ТТН',
    unknown: 'Связь не определена',
  }
  return labels[relation]
}

const spreadsheetNumberFormatter = new Intl.NumberFormat('uk-UA', {
  maximumFractionDigits: 2,
  useGrouping: false,
})

function formatSpreadsheetNumber(value: number) {
  return spreadsheetNumberFormatter.format(value)
}

function spreadsheetProductLabel(product: OrderProduct) {
  const productName = [product.name.trim(), product.size.trim()].filter(Boolean).join(' ')
  return `${productName} × ${getRemainingQuantity(product)}`
}

function spreadsheetOrderComment(order: Order) {
  const paymentMethod = displayPaymentMethod(order.delivery.paymentMethod)
  const ttn = order.delivery.ttn
    ? deliveryTtnForClipboard(order.delivery.carrier, order.delivery.ttn)
    : ''
  return [paymentMethod === '—' ? '' : paymentMethod, ttn, order.displayNumber ?? String(order.id)]
    .filter(Boolean)
    .join(' ')
}

function spreadsheetPlatformLabel(order: Order) {
  const platform = orderBusinessPlatform(order)
  return platform === 'Эпицентр' ? 'Эпик' : platform
}

async function copyOrderNumber(order: Order) {
  if (!isClipboardSupported.value) return
  try {
    await copy(order.displayNumber ?? String(order.id))
    if (copied.value) showInlineActionNotice(`copy-order:${order.id}`, 'Скопировано')
  } catch {}
}

async function copyOrderForSpreadsheet(order: Order) {
  if (!isClipboardSupported.value) return

  const products = order.products
    .filter((product) => getRemainingQuantity(product) > 0)
    .map(spreadsheetProductLabel)
    .join(', ')
  const cells = [
    order.date,
    spreadsheetPlatformLabel(order),
    products,
    formatSpreadsheetNumber(getNetOrderCost(order)),
    formatSpreadsheetNumber(getNetOrderAmount(order)),
    order.paymentAmount ? formatSpreadsheetNumber(order.paymentAmount) : '',
    formatSpreadsheetNumber(getNetRoyalty(order)),
    formatSpreadsheetNumber(order.shipping),
    '',
    '',
    '',
    spreadsheetOrderComment(order),
  ]

  try {
    await copy(cells.join('\t'))
    if (!isSpreadsheetOrderCopied(order) && !(await setSpreadsheetOrderCopied(order, true))) return
    if (copied.value) showInlineActionNotice(`copy-excel:${order.id}`, 'Строка скопирована')
  } catch {
    showSyncError('Не удалось скопировать строку для Excel.')
  }
}

function oneCClipboardText(delivery: Delivery) {
  const ttn = deliveryTtnForClipboard(delivery.carrier, delivery.ttn).trim()
  if (!ttn) return ''

  switch (carrierIcon(delivery.carrier)) {
    case 'nova':
      return `дроп ${ttn}`
    case 'rozetka':
      return `дроп Розетка ${ttn}`
    case 'meest':
      return `дроп Мист ${ttn}`
    case 'ukr':
      return `дроп Укрпочта ${ttn}  (068-565-55-52)`
    default:
      return ''
  }
}

async function copyTtn(delivery: Delivery, orderId: Order['id']) {
  if (!delivery.ttn || !isClipboardSupported.value) return
  try {
    await copy(deliveryTtnForClipboard(delivery.carrier, delivery.ttn))
    if (copied.value) showInlineActionNotice(`copy-ttn:${orderId}`, 'Скопировано')
  } catch {}
}

async function copyHistoricalTtn(delivery: Delivery, ttn: string, noticeKey: string) {
  if (!ttn || !isClipboardSupported.value) return
  try {
    await copy(deliveryTtnForClipboard(delivery.carrier, ttn).replace(/\s+/g, ''))
    if (copied.value) showInlineActionNotice(noticeKey, 'Скопировано')
  } catch {}
}

const oneCStorageKey = computed(() => 'specmarket-crm-1c:' + (user.value?.id ?? ''))
const copiedOneC = ref(new Set<string>())
watch(oneCStorageKey, key => {
  copiedOneC.value = new Set(readStoredStringArray(key))
}, { immediate: true })

function oneCKey(order: Order) {
  return JSON.stringify([order.remoteId ?? order.id, carrierIcon(order.delivery.carrier), labelTtnKey(order.delivery.ttn)])
}

async function copyOneCTemplate(order: Order) {
  if (!isClipboardSupported.value) return
  const text = oneCClipboardText(order.delivery)
  if (!text) return
  const key = oneCKey(order)
  const owner = oneCStorageKey.value
  try {
    await copy(text)
    if (!copied.value || owner !== oneCStorageKey.value) return
    copiedOneC.value.delete(key)
    copiedOneC.value.add(key)
    const recent = [...copiedOneC.value].slice(-1000)
    copiedOneC.value = new Set(recent)
    savePreference(owner, JSON.stringify(recent))
    showInlineActionNotice(`copy-1c:${order.id}`, 'Скопировано')
  } catch {}
}

function labelTtnKey(value?: string) {
  return (value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

function canSendOrderLabel(order: Order) {
  const kind = carrierIcon(order.delivery.carrier)
  return (
    !isGuest.value &&
    Boolean(order.remoteId && order.delivery.ttn.trim()) &&
    (kind === 'rozetka' || kind === 'meest')
  )
}

function labelSentForCurrentTtn(order: Order) {
  return (
    Boolean(order.delivery.labelEmailSentAt) &&
    labelTtnKey(order.delivery.labelEmailSentTtn) === labelTtnKey(order.delivery.ttn)
  )
}

type LabelReminderState = { ttn: string; startedAt: number; notified: number }
function needsOrderLabelReminder(order: Order) {
  if (!canSendOrderLabel(order) || labelSentForCurrentTtn(order)) return false
  if (orderStatusTone(order) !== 'blue') return false
  const status = displayOrderStatus(order.status).trim().toLowerCase()
  const deliveryStatus = displayDeliveryStatus(order.delivery.status).trim().toLowerCase()
  return !/отправлен|відправлен|shipped|заверш|виконан|выполнен|completed|finished|closed|закрыт|закрит/.test(status) &&
    !/отправлен|відправлен|получен|отриман|доставлен|delivered|on_the_way|in_transit|shipped/.test(deliveryStatus)
}
const labelReminderThresholds = [5, 10, 15] as const
const labelReminderStates = ref<Record<string, LabelReminderState>>({})
const labelReminderToasts = ref<Array<{ id: number; remoteId: string; text: string }>>([])
const labelReminderNow = ref(Date.now())
let nextLabelReminderToastId = 0
let labelReminderInterval: ReturnType<typeof window.setInterval> | undefined
let labelReminderInitialized = false
let labelReminderStoreKey = ''

function persistLabelReminders() {
  if (!labelReminderInitialized || !labelReminderStoreKey) return
  try {
    window.localStorage.setItem(labelReminderStoreKey, JSON.stringify(labelReminderStates.value))
  } catch (error) {
    console.error('Не удалось сохранить напоминания о бирках:', error)
  }
}

function initializeLabelReminders() {
  labelReminderStoreKey = `${labelReminderStorageKey}:${user.value?.id ?? 'local'}`
  let stored: unknown = null
  try {
    stored = JSON.parse(window.localStorage.getItem(labelReminderStoreKey) ?? 'null')
  } catch {
    stored = null
  }
  const isFirstLoad = !stored || typeof stored !== 'object' || Array.isArray(stored)
  const restored: Record<string, LabelReminderState> = {}
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [remoteId, raw] of Object.entries(stored)) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Partial<LabelReminderState>
      if (
        typeof item.ttn !== 'string' ||
        typeof item.startedAt !== 'number' ||
        !Number.isFinite(item.startedAt) ||
        typeof item.notified !== 'number'
      )
        continue
      restored[remoteId] = {
        ttn: item.ttn,
        startedAt: Math.max(0, item.startedAt),
        notified: Math.min(3, Math.max(0, Math.floor(item.notified))),
      }
    }
  }
  // First visit: remember existing TTNs without starting old timers.
  if (isFirstLoad) {
    for (const order of orders.value) {
      if (!order.remoteId) continue
      restored[order.remoteId] = { ttn: labelTtnKey(order.delivery.ttn), startedAt: 0, notified: 0 }
    }
  }
  labelReminderStates.value = restored
  labelReminderInitialized = true
  reconcileLabelReminders()
}

function reconcileLabelReminders() {
  if (!labelReminderInitialized) return
  const next = { ...labelReminderStates.value }
  const currentIds = new Set<string>()
  const now = Date.now()
  for (const order of orders.value) {
    if (!order.remoteId) continue
    currentIds.add(order.remoteId)
    const ttn = labelTtnKey(order.delivery.ttn)
    const previous = next[order.remoteId]
    if (!previous || previous.ttn !== ttn) {
      next[order.remoteId] = {
        ttn,
        startedAt: ttn && needsOrderLabelReminder(order) ? now : 0,
        notified: 0,
      }
      labelReminderToasts.value = labelReminderToasts.value.filter(
        (toast) => toast.remoteId !== order.remoteId,
      )
    } else if (!needsOrderLabelReminder(order)) {
      next[order.remoteId] = { ttn, startedAt: 0, notified: 0 }
      labelReminderToasts.value = labelReminderToasts.value.filter(
        (toast) => toast.remoteId !== order.remoteId,
      )
    }
  }
  for (const remoteId of Object.keys(next)) {
    if (!currentIds.has(remoteId)) delete next[remoteId]
  }
  labelReminderStates.value = next
  persistLabelReminders()
  checkLabelReminderThresholds()
}

function checkLabelReminderThresholds() {
  if (!labelReminderInitialized) return
  const now = Date.now()
  labelReminderNow.value = now
  if (documentVisibility.value !== 'visible') return
  let changed = false
  for (const order of orders.value) {
    if (!order.remoteId || !needsOrderLabelReminder(order)) continue
    const state = labelReminderStates.value[order.remoteId]
    if (!state?.startedAt || state.ttn !== labelTtnKey(order.delivery.ttn)) continue
    const due = labelReminderThresholds.filter(
      (minutes) => now - state.startedAt >= minutes * 60_000,
    ).length
    if (due <= state.notified) continue
    // After sleep/reload show one current reminder, not a burst of old toasts.
    state.notified = due
    changed = true
    labelReminderToasts.value = labelReminderToasts.value.filter(
      (toast) => toast.remoteId !== order.remoteId,
    )
    labelReminderToasts.value.push({
      id: ++nextLabelReminderToastId,
      remoteId: order.remoteId,
      text: `Бирка не отправлена · ${orderBusinessPlatform(order)} · №${order.displayNumber ?? order.id} · ${labelReminderThresholds[due - 1]} мин`,
    })
    playToastSound()
  }
  if (changed) persistLabelReminders()
}

const overdueLabelOrders = computed(() =>
  orders.value.filter((order) => {
    if (!order.remoteId || !needsOrderLabelReminder(order)) return false
    const state = labelReminderStates.value[order.remoteId]
    return Boolean(
      state?.startedAt &&
      state.ttn === labelTtnKey(order.delivery.ttn) &&
      labelReminderNow.value - state.startedAt >= 15 * 60_000,
    )
  }),
)

async function navigateToLabelOrder(remoteId: string) {
  const order = orders.value.find((item) => item.remoteId === remoteId)
  if (!order) return
  labelReminderToasts.value = labelReminderToasts.value.filter(
    (toast) => toast.remoteId !== remoteId,
  )
  await navigateToReminderOrder(remoteId)
}

async function navigateToReminderOrder(remoteId: string) {
  const order = orders.value.find((item) => item.remoteId === remoteId)
  if (!order) return
  platformFilter.value = 'all'
  isShowingNotInExcel.value = false
  isShowingUnpaidOnly.value = false
  isShowingCancellations.value = false
  isShowingReturns.value = false
  isShowingUnshipped.value = false
  searchQuery.value = String(order.displayNumber ?? order.id)
  debouncedSearchQuery.value = searchQuery.value
  orderListPeriod.value = 'custom'
  orderListFrom.value = order.date
  orderListTo.value = order.date
  expandedOrderId.value = order.id
  await nextTick()
  document.getElementById(`order-${order.id}`)?.scrollIntoView({ block: 'center' })
}

function formatLabelEmailSentAt(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat('uk-UA', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'Europe/Kyiv',
  }).format(date)
}

const deliveryStatusEventDateTimeFormatter = new Intl.DateTimeFormat('uk-UA', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Europe/Kyiv',
})

function isValidDeliveryStatusLocalDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
) {
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute
  )
}

function formatDeliveryStatusEventAt(value?: string) {
  const source = value?.trim() ?? ''
  if (!source) return ''

  const hasExplicitTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(source)
  const timeFirst = hasExplicitTimezone
    ? null
    : source.match(/^(\d{2}):(\d{2})(?::\d{2})?\s+(\d{2})[-.](\d{2})[-.](\d{4})$/)
  if (timeFirst) {
    const [, hour, minute, day, month, year] = timeFirst
    if (
      isValidDeliveryStatusLocalDate(
        Number(year),
        Number(month),
        Number(day),
        Number(hour),
        Number(minute),
      )
    ) {
      return `${hour}:${minute} ${day}.${month}.${year}`
    }
    return ''
  }

  const dayFirst = hasExplicitTimezone
    ? null
    : source.match(/^(\d{2})[-.](\d{2})[-.](\d{4})(?:[ T](\d{2}):(\d{2})(?::\d{2})?)?/)
  if (dayFirst) {
    const [, day, month, year, hour, minute] = dayFirst
    if (
      hour &&
      minute &&
      isValidDeliveryStatusLocalDate(
        Number(year),
        Number(month),
        Number(day),
        Number(hour),
        Number(minute),
      )
    ) {
      return `${hour}:${minute} ${day}.${month}.${year}`
    }
    return ''
  }

  const yearFirst = hasExplicitTimezone
    ? null
    : source.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::\d{2})?)?/)
  if (yearFirst) {
    const [, year, month, day, hour, minute] = yearFirst
    if (
      hour &&
      minute &&
      isValidDeliveryStatusLocalDate(
        Number(year),
        Number(month),
        Number(day),
        Number(hour),
        Number(minute),
      )
    ) {
      return `${hour}:${minute} ${day}.${month}.${year}`
    }
    return ''
  }

  if (!hasExplicitTimezone) return ''
  const date = new Date(source)
  if (!Number.isFinite(date.getTime())) return ''
  const parts = deliveryStatusEventDateTimeFormatter.formatToParts(date)
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? ''
  return `${part('hour')}:${part('minute')} ${part('day')}.${part('month')}.${part('year')}`
}

function labelEmailInlineError(orderId: Order['id']) {
  return labelEmailErrorByOrderId.value[String(orderId)] ?? ''
}

function clearLabelEmailInlineError(orderId: Order['id']) {
  const key = String(orderId)
  if (!(key in labelEmailErrorByOrderId.value)) return
  const next = { ...labelEmailErrorByOrderId.value }
  delete next[key]
  labelEmailErrorByOrderId.value = next
}

function setLabelEmailInlineError(orderId: Order['id'], message: string) {
  labelEmailErrorByOrderId.value = {
    ...labelEmailErrorByOrderId.value,
    [String(orderId)]: message,
  }
}

function openOrderLabelEmail(order: Order) {
  if (!canSendOrderLabel(order) || isSendingLabelEmail.value) return
  if (
    labelSentForCurrentTtn(order) &&
    !window.confirm('Бирка для текущей ТТН уже отправлена. Отправить повторно?')
  )
    return
  clearLabelEmailInlineError(order.id)
  labelEmailOrderId.value = order.id
  resetOrderLabelFilePicker()
  openOrderLabelFilePicker()
}

async function functionErrorMessage(error: unknown) {
  if (!error || typeof error !== 'object') return ''
  const candidate = error as { context?: unknown; message?: unknown }
  if (candidate.context instanceof Response) {
    const payload = (await candidate.context
      .clone()
      .json()
      .catch(() => null)) as { message?: unknown } | null
    if (typeof payload?.message === 'string') return payload.message
  }
  return typeof candidate.message === 'string' ? candidate.message : ''
}

async function sendOrderLabelEmail(file: File) {
  const order = orders.value.find((item) => item.id === labelEmailOrderId.value)
  if (!supabase || !order || !canSendOrderLabel(order) || isSendingLabelEmail.value) return
  if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
    const message = 'Можно выбрать только PDF-бирку.'
    setLabelEmailInlineError(order.id, message)
    showSyncError(message)
    return
  }

  isSendingLabelEmail.value = true
  const form = new FormData()
  form.append('orderId', order.remoteId ?? '')
  form.append('file', file, file.name)
  const { data, error } = await supabase.functions.invoke('send-order-label-email', {
    method: 'POST',
    body: form,
  })
  if (error || !data?.ok) {
    const message =
      data?.message || (await functionErrorMessage(error)) || 'Не удалось отправить бирку по email.'
    setLabelEmailInlineError(order.id, message)
    showSyncError(message)
    isSendingLabelEmail.value = false
    return
  }

  order.delivery.labelEmailSentAt = String(data.sentAt)
  order.delivery.labelEmailSentTtn = String(data.ttn)
  order.delivery.labelEmailMessageId = data.messageId ? String(data.messageId) : undefined
  reconcileLabelReminders()
  cacheDemoOrders()
  clearLabelEmailInlineError(order.id)
  isSendingLabelEmail.value = false
  showSyncMessage(`Бирка отправлена на ${String(data.recipient)}.`)
}

watch(orderLabelFiles, (files) => {
  const file = files?.[0]
  if (!file) return
  void sendOrderLabelEmail(file).finally(() => {
    resetOrderLabelFilePicker()
    labelEmailOrderId.value = null
  })
})

function openEpicentrOrder(order: Order) {
  if (!order.externalId) return
  closePrintRegistry()
  window.open(
    `https://admin.epicentrm.com.ua/oms/orders/${order.externalId}`,
    '_blank',
    'noopener,noreferrer',
  )
}

function openPromOrder(order: Order) {
  const promId = String(order.externalId ?? order.id).replace(/^prom:/, '')
  if (!promId) return
  closePrintRegistry()
  window.open(`https://my.prom.ua/cms/order/edit/${promId}`, '_blank', 'noopener,noreferrer')
}

function openKastaOrder(order: Order) {
  const kastaId = String(order.externalId ?? order.id).replace(/^kasta:/, '')
  if (!kastaId) return
  closePrintRegistry()
  window.open(
    `https://hub.kasta.ua/customer-orders/all?order=${encodeURIComponent(kastaId)}`,
    '_blank',
    'noopener,noreferrer',
  )
}

function syncProductRoyaltyAmount(order: Order, product: OrderProduct) {
  product.royaltyManual = true
  product.royaltyAmount = product.price * product.quantity * ((product.royaltyPercent ?? 0) / 100)
  persistOrders(order)
}

function syncProductRoyaltyPercent(order: Order, product: OrderProduct) {
  product.royaltyManual = true
  const amount = product.price * product.quantity
  product.royaltyPercent = amount === 0 ? 0 : ((product.royaltyAmount ?? 0) / amount) * 100
  persistOrders(order)
}

function syncAcquiringAmount(order: Order) {
  order.acquiring = getOrderAmount(order) * ((order.acquiringPercent ?? 0) / 100)
  persistOrders(order)
}

function syncAcquiringPercent(order: Order) {
  const amount = getOrderAmount(order)
  order.acquiringPercent = amount === 0 ? 0 : (order.acquiring / amount) * 100
  persistOrders(order)
}

function parseOrderNumber(event: Event) {
  const value = Number((event.target as HTMLInputElement).value.replace(',', '.'))
  return Number.isFinite(value) ? value : 0
}

function updateProductRoyaltyPercent(product: OrderProduct, key: string, event: Event) {
  const raw = (event.target as HTMLInputElement).value
  editingOrderValue.value[key] = raw
  product.royaltyPercent = parseOrderNumber(event)
  product.royaltyManual = true
  product.royaltyAmount = product.price * product.quantity * ((product.royaltyPercent ?? 0) / 100)
}

function updateProductRoyaltyAmount(product: OrderProduct, key: string, event: Event) {
  const raw = (event.target as HTMLInputElement).value
  editingOrderValue.value[key] = raw
  product.royaltyAmount = parseOrderNumber(event)
  product.royaltyManual = true
  const amount = product.price * product.quantity
  product.royaltyPercent = amount === 0 ? 0 : ((product.royaltyAmount ?? 0) / amount) * 100
}

function orderCellValue(key: string, value: number | undefined) {
  return editingOrderValue.value[key] ?? formatOrderNumber(value)
}

function financialOrderCellValue(key: string, value: number | undefined) {
  return editingOrderValue.value[key] ?? (value ?? 0).toFixed(2).replace('.', ',')
}

function updateOrderFinancial(
  order: Order,
  field: 'shipping' | 'paymentAmount' | 'acquiring' | 'acquiringPercent' | 'extraExpenses',
  key: string,
  event: Event,
) {
  const raw = (event.target as HTMLInputElement).value
  editingOrderValue.value[key] = raw
  const value = Number(raw.replace(',', '.'))
  if (Number.isFinite(value)) {
    order[field] = value
    if (field === 'shipping') order.delivery.shippingSource = 'manual'
    if (field === 'acquiringPercent') order.acquiring = getOrderAmount(order) * (value / 100)
    if (field === 'acquiring') {
      const amount = getOrderAmount(order)
      order.acquiringPercent = amount === 0 ? 0 : (value / amount) * 100
    }
  }
}

function orderFromEditKey(key: string) {
  return orders.value.find((order) => key.startsWith(`${order.id}-`))
}

async function toggleOrderCell(key: string, event: KeyboardEvent, onCommit?: () => void) {
  if (isGuest.value) return
  const order = orderFromEditKey(key)
  if (editingOrderCell.value === key) {
    onCommit?.()
    editingOrderCell.value = null
    delete editingOrderValue.value[key]
    persistOrders(order)
    return
  }
  markRemoteOrderLocallyChanged(order?.remoteId)
  editingOrderCell.value = key
  editingOrderValue.value[key] = (event.target as HTMLInputElement).value
  await nextTick()
  ;(event.target as HTMLInputElement).select()
}

function selectOrderCell(key: string) {
  selectedOrderCell.value = key
}

function updateOrderNumber(
  order: Order,
  product: OrderProduct,
  field: 'quantity' | 'price' | 'cost' | 'costUsd',
  key: string,
  event: Event,
) {
  const raw = (event.target as HTMLInputElement).value
  editingOrderValue.value[key] = raw
  const value = Number(raw.replace(',', '.'))
  if (!Number.isFinite(value)) return
  if (field === 'costUsd') {
    const rate = usdRateForOrderDate(order.date)
    if (value !== 0 && rate <= 0) {
      showSyncError('Нет курса USD на дату заказа. Добавьте курс в прайсе.')
      return
    }
    product.costManual = true
    product.costUsd = value
    if (value !== 0) product.cost = value * rate
    return
  }
  product[field] = value
  if (field === 'cost') {
    product.costManual = true
    product.costUsd = 0
  }
}

function flushDeferredRemoteOrder(order: Order | undefined) {
  const remoteId = order?.remoteId
  if (!remoteId || !deferredRemoteOrderIds.delete(remoteId)) return
  queueRemoteOrderRefresh(remoteId)
}

function finishOrderCell(key: string, onCommit?: () => void) {
  const order = orderFromEditKey(key)
  if (editingOrderCell.value === key) {
    onCommit?.()
    editingOrderCell.value = null
    delete editingOrderValue.value[key]
    persistOrders(order)
  }
  selectedOrderCell.value = key
  flushDeferredRemoteOrder(order)
}

function trimProductSelection(event: MouseEvent) {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount !== 1 || !(event.currentTarget instanceof Element)) return
  const range = selection.getRangeAt(0)
  const node = range.startContainer
  if (node !== range.endContainer || !(node instanceof Text) || !event.currentTarget.contains(node)) return
  const text = range.toString()
  const word = text.trim()
  if (!word || word === text || /\s/.test(word)) return
  const start = range.startOffset + text.indexOf(word)
  selection.setBaseAndExtent(node, start, node, start + word.length)
}

function orderDateTime(order: Order) {
  const date = parseOrderDate(order.date)
  const [hours, minutes] = (order.time ?? '00:00').split(':').map(Number)
  return date ? date.setHours(hours ?? 0, minutes ?? 0, 0, 0) : 0
}
</script>

<template>
  <div
    v-if="!user"
    class="flex min-h-screen items-center justify-center bg-slate-50 p-4 text-slate-900"
  >
    <form
      class="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-7 shadow-xl"
      @submit.prevent="signIn"
    >
      <p class="text-xs font-bold tracking-[0.2em] text-slate-950">SPECMARKET CRM</p>
      <h1 class="mt-3 text-3xl font-semibold">Вход в CRM</h1>
      <p class="mt-2 text-sm text-slate-500">
        Войди, чтобы увидеть общие заказы и цены на всех устройствах.
      </p>
      <input
        v-model="email"
        required
        class="mt-6 w-full rounded-xl border border-slate-200 px-3 py-3"
        placeholder="Email"
        type="email"
      />
      <div class="relative mt-3">
        <input
          v-model="password"
          required
          class="w-full rounded-xl border border-slate-200 px-3 py-3 pr-12"
          placeholder="Пароль"
          :type="showPassword ? 'text' : 'password'"
        /><button
          class="absolute inset-y-0 right-0 px-4 text-slate-500 hover:text-emerald-700"
          type="button"
          @click="showPassword = !showPassword"
        >
          {{ showPassword ? 'Скрыть' : 'Показать' }}
        </button>
      </div>
      <p v-if="authError" class="mt-3 text-sm text-rose-700">{{ authError }}</p>
      <button
        class="mt-5 w-full rounded-xl bg-emerald-700 px-4 py-3 font-semibold text-white hover:bg-emerald-800"
        :disabled="isSigningIn"
        type="submit"
      >
        {{ isSigningIn ? 'Входим…' : 'Войти' }}
      </button>
    </form>
  </div>
  <div v-else class="min-h-screen bg-slate-50 text-slate-900">
    <div
      class="pointer-events-none fixed inset-x-0 top-4 z-50 mx-auto flex max-w-md flex-col gap-2 px-4"
    >
      <p
        v-for="toast in newOrderToasts"
        :key="toast.id"
        class="whitespace-pre-line rounded-xl bg-slate-900 px-4 py-3 text-center text-sm font-semibold text-white shadow-lg"
      >
        {{ toast.text }}
      </p>
    </div>
    <div
      v-if="labelReminderToasts.length"
      class="fixed top-20 right-4 z-[90] flex max-w-sm flex-col gap-2"
      role="status"
      aria-live="polite"
    >
      <button
        v-for="toast in labelReminderToasts"
        :key="toast.id"
        type="button"
        class="rounded-xl border border-amber-400 bg-amber-100 px-4 py-3 text-left text-sm font-semibold text-amber-950 shadow-lg"
        @click="navigateToLabelOrder(toast.remoteId)"
      >
        {{ toast.text }} · Открыть заказ
      </button>
    </div>
    <RouterLink
      class="fixed right-0 top-1/2 z-[80] flex -translate-y-1/2 cursor-pointer flex-col items-center gap-0.5 rounded-l-xl border border-emerald-300 bg-white px-2 py-3 text-sm font-bold leading-none text-emerald-800 shadow-lg transition hover:bg-emerald-50"
      :to="{
        path: '/prices',
        query: {
          ...(expandedOrderId ? { returnOrder: expandedOrderId } : {}),
          ...(searchQuery ? { returnSearch: searchQuery } : {}),
          ...(isPromRegistryDraft ? { returnRegistry: '1' } : {}),
        },
      }"
      title="Открыть цены и себестоимость"
      ><span>Ц</span><span>Е</span><span>Н</span><span>Ы</span></RouterLink
    >
    <button
      v-if="visibleOrders.length > 0 && windowScrollY > 320"
      class="fixed top-1/2 left-5 z-[85] flex size-12 -translate-y-1/2 items-center justify-center rounded-full border border-slate-300 bg-white text-slate-700 shadow-lg transition hover:border-emerald-400 hover:bg-emerald-50 hover:text-emerald-800"
      type="button"
      title="Наверх"
      aria-label="Наверх"
      @click="scrollOrdersToTop"
    >
      <ArrowUp class="size-5" aria-hidden="true" />
    </button>
    <div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
      <DirectPaymentReminder
        @open-order="navigateToReminderOrder"
        :enabled="Boolean(user) && !isGuest"
        :orders="orders"
        @applied="refreshRemoteOrders([$event])"
      />
      <header class="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
        <div class="shrink-0">
          <p class="text-xs font-bold tracking-[0.2em] text-slate-950">SPECMARKET CRM</p>
          <h1
            class="mt-2 flex items-center gap-2 text-sm font-semibold"
            :class="{
              'text-emerald-700': ordersRealtimeSubscribed,
              'text-red-700': !ordersRealtimeSubscribed,
            }"
            :title="
              ordersRealtimeSubscribed
                ? 'Realtime подключён'
                : realtimeStatusDetail || 'Realtime переподключается'
            "
          >
            <span
              class="size-2 rounded-full"
              :class="{
                'bg-emerald-500': ordersRealtimeSubscribed,
                'bg-red-500': !ordersRealtimeSubscribed,
              }"
              aria-hidden="true"
            ></span>
            {{ ordersRealtimeSubscribed ? 'Онлайн' : 'Оффлайн' }}
          </h1>
        </div>
        <div
          v-if="overdueLabelOrders.length"
          class="max-w-sm rounded-xl border-2 border-amber-500 bg-amber-100 px-3 py-2 text-sm font-semibold text-amber-950 shadow-sm"
          role="status"
        >
          <p>Не отправлены бирки: {{ overdueLabelOrders.length }}</p>
          <div class="mt-1 flex max-h-28 flex-wrap gap-1 overflow-y-auto">
            <button
              v-for="order in overdueLabelOrders"
              :key="order.remoteId"
              type="button"
              class="rounded-md bg-white px-2 py-1 underline hover:bg-amber-50"
              @click="navigateToLabelOrder(order.remoteId!)"
            >
              №{{ order.displayNumber ?? order.id }}
            </button>
          </div>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-2 xl:flex-nowrap">
          <button
            v-if="!isGuest"
            class="whitespace-nowrap rounded-xl border border-violet-200 bg-white px-3 py-2.5 text-sm font-semibold text-violet-700 shadow-sm transition hover:bg-violet-50"
            type="button"
            @click="!isGuest && openPromRegistryFilePicker()"
          >
            <Upload class="size-4" aria-hidden="true" /> Импортировать реестр
          </button>
          <button
            v-if="!isGuest"
            class="whitespace-nowrap rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm font-semibold text-amber-900 shadow-sm transition hover:bg-amber-100 disabled:cursor-wait disabled:opacity-60"
            type="button"
            @click="openPrintRegistry"
          >
            Реестр печати
          </button>
          <RouterLink
            class="inline-flex items-center gap-2 whitespace-nowrap rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-semibold text-slate-700 shadow-sm transition hover:border-emerald-300 hover:text-emerald-800"
            to="/settings"
          >
            <Settings class="size-4" aria-hidden="true" /> Настройки
          </RouterLink>
          <button
            v-if="!isGuest"
            class="whitespace-nowrap rounded-xl border border-sky-200 bg-sky-50 px-3 py-2.5 text-sm font-semibold text-sky-800 shadow-sm transition hover:bg-sky-100 disabled:cursor-wait disabled:opacity-60"
            :disabled="isMarketplaceSyncBusy"
            type="button"
            @click="syncNewAllPlatforms"
          >
            <RefreshCw
              class="mr-1 inline size-4"
              :class="{ 'animate-spin': isSyncingAllPlatforms }"
              aria-hidden="true"
            />
            {{ isSyncingAllPlatforms ? 'Синхронизация…' : 'Новые заказы' }}
          </button>
          <button
            v-if="!isGuest"
            class="whitespace-nowrap rounded-xl border border-violet-200 bg-violet-50 px-3 py-2.5 text-sm font-semibold text-violet-800 shadow-sm transition hover:bg-violet-100 disabled:cursor-wait disabled:opacity-60"
            :disabled="isSyncingDelivery || syncingDeliveryOrderId !== null"
            type="button"
            @click="syncDeliveryTracking"
          >
            <RefreshCw
              class="mr-1 inline size-4"
              :class="{ 'animate-spin': isSyncingDelivery }"
              aria-hidden="true"
            />
            {{ isSyncingDelivery ? 'Обновление…' : 'Доставки' }}
          </button>
          <div class="relative shrink-0">
            <button
              v-if="!isGuest"
              class="whitespace-nowrap rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2.5 text-sm font-semibold text-indigo-800 shadow-sm transition hover:bg-indigo-100 disabled:cursor-wait disabled:opacity-60"
              :disabled="isMarketplaceSyncBusy"
              type="button"
              @click="syncFullAllPlatforms"
            >
              <RefreshCw
                class="mr-1 inline size-4"
                :class="{ 'animate-spin': isSyncingAllPlatforms }"
                aria-hidden="true"
              />
              {{ isSyncingAllPlatforms ? 'Синхронизация…' : 'Полная синхронизация' }}
            </button>
            <button
              class="whitespace-nowrap rounded-xl border px-3 py-2 text-sm font-semibold transition disabled:opacity-50 lg:hidden"
              :class="{
                'absolute inset-x-0 top-full z-20 mt-1.5': !isGuest,
                'border-rose-500 bg-rose-50 text-rose-700': isShowingNotInExcel,
                'border-slate-200 text-slate-600 hover:border-amber-300 hover:bg-amber-50':
                  !isShowingNotInExcel,
              }"
              type="button"
              :disabled="isPromRegistryView"
              @click="toggleNotInExcel"
            >
              Не в Excel · {{ notInExcelOrdersCount }}
            </button>
          </div>
          <button
            v-if="!isGuest"
            class="whitespace-nowrap rounded-xl bg-emerald-700 px-3 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-800"
            type="button"
            @click="openNewOrderDialog"
          >
            <Plus class="mr-1 inline size-4" aria-hidden="true" /> Новый заказ
          </button>
          <button
            class="ml-1 grid size-10 shrink-0 place-items-center rounded-xl border border-slate-200 bg-white shadow-sm transition hover:border-sky-300 hover:bg-sky-50"
            type="button"
            title="Выйти"
            aria-label="Выйти"
            @click="signOut"
          >
            <LogOut class="size-5" aria-hidden="true" />
          </button>
        </div>
      </header>
      <p
        v-if="isGuest"
        class="mt-5 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm font-medium text-sky-900"
      >
        Гостевой режим: доступен только просмотр данных.
      </p>
      <p
        v-else-if="syncEpicentrMessage"
        class="mt-5 whitespace-pre-line rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-900 transition-opacity duration-500"
        :class="syncNoticeVisible ? 'opacity-100' : 'opacity-0'"
      >
        {{ syncEpicentrMessage }}
      </p>
      <p
        v-if="promRegistryError"
        class="mt-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800"
      >
        {{ promRegistryError }}
      </p>
      <section
        v-if="!isGuest && promDeliveredConfirmationOrders.length"
        class="mt-5 rounded-2xl border border-green-300 bg-green-50 p-4 shadow-sm"
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p class="font-semibold text-green-950">Получены перевозчиком — подтвердить в Prom</p>
            <p class="mt-1 text-sm text-green-800">
              До подтверждения заказы остаются зелёными. После успешного изменения Prom на
              «Виконано» — оранжевыми.
            </p>
          </div>
          <button
            class="rounded-lg border border-green-300 bg-white px-3 py-1.5 text-sm font-semibold text-green-800 hover:bg-green-100"
            type="button"
            @click="selectAllPromDeliveredOrders"
          >
            Выбрать все
          </button>
        </div>
        <div class="mt-3 grid gap-2">
          <div
            v-for="order in promDeliveredConfirmationOrders"
            :key="`prom-complete:${order.id}`"
            class="flex items-center gap-3 rounded-xl border border-green-200 bg-white px-3 py-2 text-sm"
          >
            <input
              :checked="isPromDeliveredOrderSelected(order)"
              class="size-4 accent-green-700"
              type="checkbox"
              :aria-label="`Выбрать заказ №${order.displayNumber ?? order.id} для подтверждения`"
              @change="togglePromDeliveredOrder(order, ($event.target as HTMLInputElement).checked)"
            />
            <span class="min-w-0 flex-1">
              <strong>№{{ order.displayNumber ?? order.id }}</strong> ·
              {{ order.delivery.recipient.trim() || 'Получатель не указан' }}
              <template v-if="order.delivery.ttn">
                ·
                <span class="inline-flex items-center gap-1 whitespace-nowrap">
                  <span class="font-semibold text-slate-700">{{
                    formatDeliveryTtn(order.delivery.carrier, order.delivery.ttn)
                  }}</span>
                  <button
                    class="relative grid size-6 shrink-0 place-items-center rounded text-violet-600 hover:bg-violet-100 hover:text-violet-800"
                    type="button"
                    title="Скопировать номер ТТН"
                    aria-label="Скопировать номер ТТН"
                    @click.prevent.stop="copyTtn(order.delivery, order.id)"
                  >
                    <Copy class="size-4" aria-hidden="true" />
                    <span
                      v-if="inlineActionNotice?.key === `copy-ttn:${order.id}`"
                      class="pointer-events-none absolute top-full right-0 z-50 mt-1 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white shadow-lg"
                      >Скопировано</span
                    >
                  </button>
                  <input
                    :checked="searchQuery === order.delivery.ttn"
                    class="ml-16 size-4 shrink-0 cursor-pointer accent-violet-600"
                    type="checkbox"
                    title="Найти заказ по ТТН"
                    :aria-label="`Найти заказ по ТТН ${order.delivery.ttn}`"
                    @change="togglePromDeliveredTtnSearch(order, ($event.target as HTMLInputElement).checked)"
                  />
                </span>
              </template>
            </span>
            <span
              class="shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold"
              :class="statusBadgeClass(order)"
              >{{ deliveryStatusForOrder(order) }}</span
            >
          </div>
        </div>
        <div class="mt-3 flex flex-wrap justify-start gap-2">
          <button
            class="rounded-xl bg-green-700 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-green-800 disabled:cursor-wait disabled:opacity-50"
            :disabled="
              isConfirmingPromDelivered ||
              isDismissingPromDelivered ||
              selectedPromDeliveredOrdersCount === 0
            "
            type="button"
            @click="confirmPromDeliveredOrders"
          >
            {{
              isConfirmingPromDelivered
                ? 'Подтверждаем…'
                : `Подтвердить в Prom (${selectedPromDeliveredOrdersCount})`
            }}
          </button>
          <button
            class="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:cursor-wait disabled:opacity-50"
            :disabled="
              isConfirmingPromDelivered ||
              isDismissingPromDelivered ||
              selectedPromDeliveredOrdersCount === 0
            "
            type="button"
            @click="dismissPromDeliveredOrders"
          >
            {{
              isDismissingPromDelivered
                ? 'Убираем…'
                : `Не подтверждать (${selectedPromDeliveredOrdersCount})`
            }}
          </button>
        </div>
      </section>
      <section
        v-if="isPromRegistryView"
        class="mt-5 rounded-2xl border border-violet-200 bg-violet-50 p-4 shadow-sm"
      >
        <div>
          <p class="font-semibold text-violet-950">
            Реестр {{ registrySourceLabel }}: {{ promRegistryFileName }}
          </p>
          <p class="mt-1 text-sm text-violet-800">
            Заказов в реестре: {{ promRegistryEntries.length }} · найдено в CRM:
            {{ promRegistryOrders.length }} · не найдено:
            {{ unmatchedPromRegistryEntries.length }}
          </p>
          <p class="mt-1 text-sm text-violet-800">
            {{ registrySource === 'Kasta' ? 'Сумма оплат по заказам CRM' : 'Сумма реестра' }}:
            {{ formatMoney(promRegistryTotals.paymentAmount) }} · эквайринг:
            {{ formatMoney(promRegistryTotals.acquiring) }} · к зачислению:
            {{ formatMoney(promRegistryNetTotal) }}
          </p>
        </div>
        <p
          v-if="unmatchedPromRegistryEntries.length"
          class="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-800"
        >
          Не найдены в CRM: {{ unmatchedPromRegistryOrderNumbers }}
        </p>
        <p v-if="isPromRegistryDraft" class="mt-3 text-sm font-medium text-violet-900">
          Это черновик: сумма оплаты и эквайринг попадут в CRM только после подтверждения. Остальные
          поля заказа сохраняются сразу.
        </p>
        <p
          v-if="
            isPromRegistryDraft &&
            (promRegistryExistingFinancials.complete || promRegistryExistingFinancials.partial)
          "
          class="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900"
        >
          Уже было заполнено: {{ promRegistryExistingFinancials.complete }} из
          {{ promRegistryOrders.length }} полностью · {{ promRegistryExistingFinancials.partial }}
          частично. Сиреневым отмечены поля, которые изменил этот черновик.
        </p>
        <p
          v-if="isPromRegistryDraft && promRegistryMismatchCount"
          class="mt-3 rounded-xl border border-amber-300 bg-amber-100 px-3 py-2 text-sm font-medium text-amber-950"
        >
          Расхождений с {{ registrySourceLabel }}: {{ promRegistryMismatchCount }}. Такие поля
          отмечены янтарным и не будут заменены автоматически.
        </p>
      </section>

      <section
        class="mt-4 grid gap-2 sm:grid-cols-2 xl:grid-cols-[0.58fr_1.04fr_1.19fr_1.05fr_minmax(0,0.85fr)]"
      >
        <article
          class="grid grid-cols-[auto_auto_auto] items-center justify-start gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm"
        >
          <p class="text-sm font-medium text-slate-600">Заказы</p>
          <div class="border-l border-slate-300 pl-2 text-left">
            <p class="text-[10px] uppercase text-slate-400">Сегодня</p>
            <p class="text-xl font-semibold leading-none">
              {{ summary.today.orders }}<span v-if="summary.today.totalOrders > summary.today.orders">|{{ summary.today.totalOrders }}</span>
            </p>
          </div>
          <div class="border-l border-slate-300 pl-2 text-left">
            <p class="text-[10px] uppercase text-slate-400">{{ orderListPeriodLabel }}</p>
            <p class="text-xl font-semibold leading-none">{{ summary.period.orders }}</p>
          </div>
          <div
            v-if="isComparingPreviousPeriod"
            class="col-span-full -mx-3 -mb-2 flex items-center justify-between border-t border-indigo-100 bg-indigo-50 px-3 py-1.5 text-xs text-indigo-700"
          >
            <span>{{ previousOrderListRangeLabel }}</span>
            <strong class="flex items-baseline justify-end gap-1 whitespace-nowrap">
              <span>{{ summary.previous.orders }}</span>
              <span
                class="text-[10px]"
                :class="percentageChangeClass(summary.period.orders, summary.previous.orders)"
              >
                {{ formatPercentageChange(summary.period.orders, summary.previous.orders) }}
              </span>
            </strong>
          </div>
        </article>
        <article
          class="grid grid-cols-[auto_auto_auto] items-center justify-start gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm"
        >
          <p class="text-sm font-medium text-slate-600">Оборот</p>
          <div class="border-l border-slate-300 pl-2 text-left">
            <p class="text-[10px] uppercase text-slate-400">Сегодня</p>
            <p class="whitespace-nowrap text-lg font-semibold leading-none">
              {{ formatMoney(summary.today.turnover) }}
            </p>
          </div>
          <div class="border-l border-slate-300 pl-2 text-left">
            <p class="text-[10px] uppercase text-slate-400">{{ orderListPeriodLabel }}</p>
            <p class="whitespace-nowrap text-lg font-semibold leading-none">
              {{ formatMoney(summary.period.turnover) }}
            </p>
          </div>
          <div
            v-if="isComparingPreviousPeriod"
            class="col-span-full -mx-3 -mb-2 flex items-center justify-between border-t border-indigo-100 bg-indigo-50 px-3 py-1.5 text-xs text-indigo-700"
          >
            <span>{{ previousOrderListRangeLabel }}</span>
            <strong class="flex items-baseline justify-end gap-1 whitespace-nowrap">
              <span>{{ formatMoney(summary.previous.turnover) }}</span>
              <span
                class="text-[10px]"
                :class="percentageChangeClass(summary.period.turnover, summary.previous.turnover)"
              >
                {{ formatPercentageChange(summary.period.turnover, summary.previous.turnover) }}
              </span>
            </strong>
          </div>
        </article>
        <article
          class="grid grid-cols-[auto_auto] items-center justify-start gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm"
        >
          <p class="max-w-28 text-sm font-medium leading-tight text-slate-600">
            Фактическая прибыль
          </p>
          <div class="border-l border-slate-300 pl-2 text-left">
            <p class="text-[10px] uppercase text-slate-400">{{ orderListPeriodLabel }}</p>
            <p class="whitespace-nowrap text-lg font-semibold leading-none">
              {{ formatMoney(summary.period.actual) }}
            </p>
          </div>
          <div
            v-if="isComparingPreviousPeriod"
            class="col-span-full -mx-3 -mb-2 flex items-center justify-between border-t border-indigo-100 bg-indigo-50 px-3 py-1.5 text-xs text-indigo-700"
          >
            <span>{{ previousOrderListRangeLabel }}</span>
            <strong class="flex items-baseline justify-end gap-1 whitespace-nowrap">
              <span>{{ formatMoney(summary.previous.actual) }}</span>
              <span
                class="text-[10px]"
                :class="percentageChangeClass(summary.period.actual, summary.previous.actual)"
              >
                {{ formatPercentageChange(summary.period.actual, summary.previous.actual) }}
              </span>
            </strong>
          </div>
        </article>
        <article
          class="grid grid-cols-[auto_auto_auto] items-center justify-start gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm"
        >
          <p class="max-w-28 text-sm font-medium leading-tight text-slate-600">Плановая прибыль</p>
          <div class="border-l border-slate-300 pl-2 text-left">
            <p class="text-[10px] uppercase text-slate-400">Сегодня</p>
            <p class="whitespace-nowrap text-lg font-semibold leading-none">
              {{ formatMoney(summary.today.planned) }}
            </p>
          </div>
          <div class="border-l border-slate-300 pl-2 text-left">
            <p class="text-[10px] uppercase text-slate-400">{{ orderListPeriodLabel }}</p>
            <p class="whitespace-nowrap text-lg font-semibold leading-none">
              {{ formatMoney(summary.period.planned) }}
            </p>
          </div>
          <div
            v-if="isComparingPreviousPeriod"
            class="col-span-full -mx-3 -mb-2 flex items-center justify-between border-t border-indigo-100 bg-indigo-50 px-3 py-1.5 text-xs text-indigo-700"
          >
            <span>{{ previousOrderListRangeLabel }}</span>
            <strong class="flex items-baseline justify-end gap-1 whitespace-nowrap">
              <span>{{ formatMoney(summary.previous.planned) }}</span>
              <span
                class="text-[10px]"
                :class="percentageChangeClass(summary.period.planned, summary.previous.planned)"
              >
                {{ formatPercentageChange(summary.period.planned, summary.previous.planned) }}
              </span>
            </strong>
          </div>
        </article>
        <article class="min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm xl:w-[calc(100%+32px)]">
          <p class="text-lg font-semibold leading-none">
            {{ formatMoney(unpaidShipmentAmount) }}
            <span class="mt-1 block text-sm font-medium text-slate-600">В дороге</span>
          </p>
          <p
            v-if="isComparingPreviousPeriod"
            class="mt-1 break-words text-xs font-semibold text-indigo-700"
          >
            {{ formatMoney(unpaidShipmentPlannedProfit) }}
            <span class="block">Плановая прибыль</span>
          </p>
        </article>
      </section>

      <section class="mt-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <button
              class="flex items-center gap-2 text-sm font-semibold text-slate-700 hover:text-slate-950"
              type="button"
              :aria-expanded="isPlatformSummaryExpanded"
              @click="isPlatformSummaryExpanded = !isPlatformSummaryExpanded"
            >
              <span>По площадкам</span>
              <ChevronDown
                class="size-4 transition-transform"
                :class="{ 'rotate-180': isPlatformSummaryExpanded }"
                aria-hidden="true"
              />
            </button>
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
              <span>
                <a
                  href="https://kyt-obmin.kh.ua/ru"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-indigo-700 underline hover:text-indigo-900"
                  >USD</a
                >: {{ kytUsdRate === null ? '—' : kytUsdRate.toFixed(2).replace('.', ',') }} грн
              </span>
              <button
                v-if="!isGuest"
                class="inline-flex items-center gap-1 font-semibold text-indigo-700 disabled:opacity-50"
                type="button"
                :disabled="isUpdatingKytUsdRate"
                @click="updateKytUsdRate"
              >
                <RefreshCw
                  class="size-3.5"
                  :class="{ 'animate-spin': isUpdatingKytUsdRate }"
                  aria-hidden="true"
                />
                {{ isUpdatingKytUsdRate ? 'Обновление…' : 'Обновить' }}
              </button>
              <time v-if="kytUsdFetchedAt" :datetime="kytUsdFetchedAt">{{
                kytUsdUpdatedLabel
              }}</time>
              <span v-if="kytUsdError" role="alert" class="text-rose-700">{{ kytUsdError }}</span>
            </div>
          </div>
          <div class="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <label
              class="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1.5 text-xs font-semibold text-indigo-700"
            >
              <input
                v-model="isComparingPreviousPeriod"
                class="size-3.5 accent-indigo-600"
                type="checkbox"
              />
              Сравнить
            </label>
            <select
              v-model="orderListPeriod"
              class="h-9 rounded-xl border border-slate-200 bg-white px-3 text-sm"
              aria-label="Общий период статистики и списка заказов"
            >
              <option value="month">Месяц</option>
              <option value="day">День</option>
              <option value="week">Неделя</option>
              <option value="decade">Декада</option>
              <option value="last30">Последние 30 дней</option>
              <option value="custom">Произвольный период</option>
              <optgroup label="Полные месяцы">
                <option v-for="month in availableFullMonths" :key="month" :value="`month:${month}`">
                  {{ formatOrderMonth(month) }}
                </option>
              </optgroup>
            </select>
            <template v-if="orderListPeriod === 'day'">
              <div
                class="flex items-center overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm"
                aria-label="Общий фильтр по одному дню"
              >
                <button
                  class="grid size-9 place-items-center text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
                  type="button"
                  aria-label="На один день назад"
                  title="На один день назад"
                  @click="shiftOrderListDate(-1)"
                >
                  <ChevronLeft class="size-4" aria-hidden="true" />
                </button>
                <input
                  v-model="orderListDate"
                  class="h-9 w-36 border-x border-slate-200 bg-white px-2 text-center text-sm font-semibold tabular-nums text-slate-700 outline-none"
                  type="date"
                  aria-label="Дата статистики и заказов"
                />
                <button
                  class="grid size-9 place-items-center text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
                  type="button"
                  aria-label="На один день вперёд"
                  title="На один день вперёд"
                  @click="shiftOrderListDate(1)"
                >
                  <ChevronRight class="size-4" aria-hidden="true" />
                </button>
              </div>
              <button
                class="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
                type="button"
                @click="showTodayInOrderList"
              >
                Сегодня
              </button>
            </template>
            <template v-if="orderListPeriod === 'custom'">
              <div
                class="relative flex h-9 w-44 items-center rounded-xl border border-slate-200 bg-white"
              >
                <input
                  :value="customDateDisplay.orderListFrom"
                  class="min-w-0 flex-1 bg-transparent pl-2 text-sm tabular-nums outline-none"
                  type="text"
                  inputmode="numeric"
                  maxlength="10"
                  placeholder="ДД.ММ.ГГГГ"
                  aria-label="Начало общего периода"
                  @input="handleCustomDateInput('orderListFrom', $event)"
                  @focus="handleCustomDateFocus"
                  @click="handleCustomDateSegmentClick"
                  @keydown="handleCustomDateKeydown('orderListFrom', $event)"
                  @blur="handleCustomDateBlur('orderListFrom')"
                />
                <button
                  class="z-10 grid size-8 shrink-0 place-items-center text-slate-500 hover:text-slate-700"
                  type="button"
                  aria-label="Открыть календарь начала общего периода"
                  title="Открыть календарь начала периода"
                  @click="handleCustomDatePicker('orderListFrom')"
                >
                  <CalendarDays class="size-4" aria-hidden="true" />
                </button>
                <input
                  ref="orderListFromPicker"
                  :value="orderListFrom"
                  class="pointer-events-none absolute right-0 top-0 size-8 opacity-0"
                  type="date"
                  tabindex="-1"
                  aria-hidden="true"
                  @change="handleCustomDatePick('orderListFrom', $event)"
                />
              </div>
              <span class="text-sm text-slate-400">—</span>
              <div
                class="relative flex h-9 w-44 items-center rounded-xl border border-slate-200 bg-white"
              >
                <input
                  :value="customDateDisplay.orderListTo"
                  class="min-w-0 flex-1 bg-transparent pl-2 text-sm tabular-nums outline-none"
                  type="text"
                  inputmode="numeric"
                  maxlength="10"
                  placeholder="ДД.ММ.ГГГГ"
                  aria-label="Конец общего периода"
                  @input="handleCustomDateInput('orderListTo', $event)"
                  @focus="handleCustomDateFocus"
                  @click="handleCustomDateSegmentClick"
                  @keydown="handleCustomDateKeydown('orderListTo', $event)"
                  @blur="handleCustomDateBlur('orderListTo')"
                />
                <button
                  class="z-10 grid size-8 shrink-0 place-items-center text-slate-500 hover:text-slate-700"
                  type="button"
                  aria-label="Открыть календарь конца общего периода"
                  title="Открыть календарь конца периода"
                  @click="handleCustomDatePicker('orderListTo')"
                >
                  <CalendarDays class="size-4" aria-hidden="true" />
                </button>
                <input
                  ref="orderListToPicker"
                  :value="orderListTo"
                  class="pointer-events-none absolute right-0 top-0 size-8 opacity-0"
                  type="date"
                  tabindex="-1"
                  aria-hidden="true"
                  @change="handleCustomDatePick('orderListTo', $event)"
                />
              </div>
            </template>
          </div>
        </div>
        <div
          v-if="isPlatformSummaryExpanded"
          class="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(190px,1fr))]"
        >
          <article
            v-for="item in platformSummary"
            :key="item.platform"
            class="grid grid-cols-[1fr_auto] items-center gap-2 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2"
            :class="{ 'lg:border-l-2 lg:border-l-slate-400': item.platform === 'Р/С' }"
          >
            <div class="min-w-0 whitespace-nowrap text-[11px] leading-4 text-slate-500">
              <p>
                Заказы: <b class="text-slate-800">{{ item.count }}</b>
              </p>
              <p>
                Оборот: <b class="text-slate-800">{{ formatMoney(item.turnover) }}</b>
              </p>
              <p>
                План: <b class="text-slate-800">{{ formatMoney(item.planned) }}</b>
              </p>
              <p>
                Факт: <b class="text-slate-800">{{ formatMoney(item.actual) }}</b>
              </p>
            </div>
            <div class="flex min-w-20 justify-end font-bold">
              <PlatformLogo :platform="item.platform" />
            </div>
            <div
              v-if="isComparingPreviousPeriod"
              class="col-span-full -mx-3 -mb-2 border-t border-indigo-100 bg-indigo-50 px-3 py-1.5 text-[11px] leading-4 text-indigo-700"
            >
              <p class="mb-1 font-semibold">{{ previousPlatformSummaryRangeLabel }}</p>
              <p class="flex justify-between gap-2">
                <span>Заказы:</span>
                <b class="flex items-baseline justify-end gap-1 whitespace-nowrap">
                  <span>{{ item.previous.count }}</span>
                  <span
                    class="text-[10px]"
                    :class="percentageChangeClass(item.count, item.previous.count)"
                  >
                    {{ formatPercentageChange(item.count, item.previous.count) }}
                  </span>
                </b>
              </p>
              <p class="flex justify-between gap-2">
                <span>Оборот:</span>
                <b class="flex items-baseline justify-end gap-1 whitespace-nowrap">
                  <span>{{ formatMoney(item.previous.turnover) }}</span>
                  <span
                    class="text-[10px]"
                    :class="percentageChangeClass(item.turnover, item.previous.turnover)"
                  >
                    {{ formatPercentageChange(item.turnover, item.previous.turnover) }}
                  </span>
                </b>
              </p>
              <p class="flex justify-between gap-2">
                <span>План:</span>
                <b class="flex items-baseline justify-end gap-1 whitespace-nowrap">
                  <span>{{ formatMoney(item.previous.planned) }}</span>
                  <span
                    class="text-[10px]"
                    :class="percentageChangeClass(item.planned, item.previous.planned)"
                  >
                    {{ formatPercentageChange(item.planned, item.previous.planned) }}
                  </span>
                </b>
              </p>
              <p class="flex justify-between gap-2">
                <span>Факт:</span>
                <b class="flex items-baseline justify-end gap-1 whitespace-nowrap">
                  <span>{{ formatMoney(item.previous.actual) }}</span>
                  <span
                    class="text-[10px]"
                    :class="percentageChangeClass(item.actual, item.previous.actual)"
                  >
                    {{ formatPercentageChange(item.actual, item.previous.actual) }}
                  </span>
                </b>
              </p>
            </div>
          </article>
        </div>
      </section>

      <section class="mt-3 rounded-2xl border-2 border-slate-300 bg-slate-100 p-3 shadow-sm">
        <div
          class="flex flex-col gap-3 rounded-xl border border-slate-300 bg-white p-4 sm:flex-row sm:flex-wrap"
        >
          <div class="relative w-full sm:max-w-md">
            <Search
              class="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-slate-500"
              aria-hidden="true"
            />
            <input
              v-model="searchQuery"
              class="w-full rounded-xl border-2 border-emerald-400 bg-white py-2 pl-10 pr-10 text-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
              placeholder="Поиск: заказ, ТТН, покупатель, товар, оплата"
            />
            <button
              v-if="searchQuery"
              class="absolute right-2 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-slate-400 hover:bg-slate-200 hover:text-slate-700"
              type="button"
              aria-label="Очистить поиск"
              @click="searchQuery = ''"
            >
              <X class="size-4" aria-hidden="true" />
            </button>
          </div>
          <select
            v-model="platformFilter"
            class="rounded-xl border border-slate-200 px-3 py-2 text-sm"
          >
            <option value="all">Все площадки</option>
            <option v-for="platform in platformOptions" :key="platform" :value="platform">
              {{ platform }}
            </option>
          </select>
          <button
            class="rounded-xl border px-3 py-2 text-sm font-semibold transition"
            :class="
              isShowingCancellations
                ? 'border-rose-500 bg-rose-50 text-rose-700'
                : 'border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50'
            "
            type="button"
            @click="toggleCancellations"
          >
            Отмены
          </button>
          <button
            class="rounded-xl border px-3 py-2 text-sm font-semibold transition"
            :class="
              isShowingReturns
                ? 'border-rose-500 bg-rose-50 text-rose-700'
                : 'border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50'
            "
            type="button"
            @click="toggleReturns"
          >
            Возвраты
          </button>
          <button
            class="rounded-xl border px-3 py-2 text-sm font-semibold transition"
            :class="
              isShowingUnshipped
                ? 'border-rose-500 bg-rose-50 text-rose-700'
                : 'border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50'
            "
            type="button"
            @click="toggleUnshipped"
          >
            Неотправленные <span class="tabular-nums">{{ unshippedOrdersCount }}</span>
          </button>
        </div>
        <div
          class="mt-3 hidden gap-x-2 gap-y-3 px-5 py-2 text-[11px] font-bold uppercase tracking-wider text-slate-500 lg:grid lg:grid-cols-[8rem_5rem_minmax(0,2fr)_5rem_5rem_5rem_minmax(0,1fr)_7.5rem] xl:grid-cols-[9rem_6.25rem_minmax(13.5rem,2fr)_5rem_5rem_5.5rem_minmax(9.5rem,1fr)_3.5rem]"
        >
          <span>Номер заказа</span><span>Статус<br />Площадка</span>
          <div class="flex min-w-0 items-center justify-between gap-2">
            <span>Товары</span>
            <div class="flex shrink-0 items-center gap-1">
              <a
                href="https://my.prom.ua/cms/order?filterSetId=all_filter_set"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Все заказы Prom"
                title="Все заказы Prom"
                class="grid size-6 place-items-center rounded border border-slate-200 bg-white hover:bg-slate-100"
              >
                <span class="size-4 overflow-hidden" aria-hidden="true">
                  <img src="/platform-logos/prom.png" alt="" class="h-5 max-w-none" />
                </span>
              </a>
              <a
                href="https://admin.epicentrm.com.ua/oms/orders"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Все заказы Эпицентра"
                title="Все заказы Эпицентра"
                class="ml-7 grid size-6 place-items-center rounded border border-slate-200 bg-white hover:bg-slate-100"
              >
                <span class="h-4 w-3.5 overflow-hidden" aria-hidden="true">
                  <img src="/platform-logos/epicentr-v166.png" alt="" class="h-4 max-w-none" />
                </span>
              </a>
            </div>
            <button
              class="shrink-0 whitespace-nowrap rounded-lg border px-2 py-1 text-xs font-semibold normal-case tracking-normal transition disabled:opacity-50"
              :class="{
                'border-rose-500 bg-rose-50 text-rose-700': isShowingNotInExcel,
                'border-slate-200 bg-white text-slate-600 hover:border-amber-300 hover:bg-amber-50':
                  !isShowingNotInExcel,
              }"
              type="button"
              :disabled="isPromRegistryView"
              @click="toggleNotInExcel"
            >
              Не в Excel · {{ notInExcelOrdersCount }}
            </button>
          </div>
          <span class="border-l border-slate-200 pl-3 text-right">Сумма заказа</span
          ><span class="border-l border-slate-200 pl-3 text-right">Факт. прибыль</span
          ><span class="border-l border-slate-200 pl-3 text-right">План. прибыль</span
          ><span class="border-l border-slate-200 pl-3">Состояние отгрузки</span
          ><button
            class="flex items-center justify-center gap-1 rounded-lg border px-2 py-1 text-[10px] font-bold normal-case tracking-normal transition"
            :class="
              isShowingUnpaidOnly
                ? 'border-rose-400 bg-rose-100 text-rose-700'
                : 'border-slate-300 bg-white text-slate-600 hover:border-rose-300 hover:text-rose-700'
            "
            type="button"
            @click="toggleUnpaidOrders"
          >
            Неоплаченные <span class="tabular-nums">{{ unpaidOrdersCount }}</span>
          </button>
        </div>
        <article
          v-for="order in displayedOrders"
          :key="order.id"
          :id="`order-${order.id}`"
          :data-order-id="String(order.id)"
          class="mb-3 overflow-hidden rounded-xl border bg-white shadow-sm transition"
          :class="
            isOrderExpanded(order)
              ? 'border-emerald-600 ring-2 ring-emerald-200 shadow-emerald-100'
              : 'border-slate-300 hover:border-slate-400'
          "
        >
          <div
            class="grid w-full gap-x-2 gap-y-3 px-5 py-4 text-left transition lg:grid-cols-[8rem_5rem_minmax(0,2fr)_5rem_5rem_5rem_minmax(0,1fr)_7.5rem] xl:grid-cols-[9rem_6.25rem_minmax(13.5rem,2fr)_5rem_5rem_5.5rem_minmax(9.5rem,1fr)_3.5rem] lg:items-center"
            :class="
              isOrderExpanded(order) ? 'bg-slate-200/80 hover:bg-slate-200' : 'hover:bg-slate-50'
            "
            role="button"
            tabindex="0"
            @click="toggleOrder(order.id)"
            @keydown.enter.self="toggleOrder(order.id)"
            @keydown.space.self.prevent="toggleOrder(order.id)"
          >
            <span
              ><span class="inline-flex items-center gap-1.5 whitespace-nowrap"
                ><button
                  v-if="order.platform === 'Эпицентр' && order.externalId"
                  class="rounded-md bg-indigo-100 p-1 text-indigo-700 ring-1 ring-indigo-200 transition hover:bg-indigo-200 hover:text-indigo-900"
                  type="button"
                  aria-label="Открыть заказ в Эпицентре"
                  @click.stop="openEpicentrOrder(order)"
                >
                  <ExternalLink class="size-5" aria-hidden="true" /></button
                ><button
                  v-if="order.platform === 'Пром' && order.externalId"
                  class="rounded-md bg-indigo-100 p-1 text-indigo-700 ring-1 ring-indigo-200 transition hover:bg-indigo-200 hover:text-indigo-900"
                  type="button"
                  aria-label="Открыть заказ в Prom"
                  @click.stop="openPromOrder(order)"
                >
                  <ExternalLink class="size-5" aria-hidden="true" /></button
                ><button
                  v-if="order.platform === 'Каста' && order.externalId"
                  class="rounded-md bg-indigo-100 p-1 text-indigo-700 ring-1 ring-indigo-200 transition hover:bg-indigo-200 hover:text-indigo-900"
                  type="button"
                  aria-label="Открыть заказ в Каста"
                  @click.stop="openKastaOrder(order)"
                >
                  <ExternalLink class="size-5" aria-hidden="true" /></button
                ><strong>{{ order.displayNumber ?? order.id }}</strong
                ><span
                  class="relative inline-flex items-center gap-1 align-middle text-sm font-semibold text-slate-400"
                  ><button
                    class="rounded p-1 text-violet-600 hover:bg-violet-100 hover:text-violet-800"
                    type="button"
                    aria-label="Скопировать номер"
                    @click.stop="copyOrderNumber(order)"
                  >
                    <Copy class="size-4" aria-hidden="true" /></button
                  ><span
                    v-if="inlineActionNotice?.key === `copy-order:${order.id}`"
                    class="pointer-events-none absolute top-full left-1/2 z-50 mt-1 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white shadow-lg"
                    >Скопировано</span
                  ></span
                ></span
              ><span class="mt-1 block text-xs text-slate-500"
                >{{ order.date }}<template v-if="order.time"> · {{ order.time }}</template></span
              ><span
                v-if="isOrderUnprinted(order)"
                class="mt-1 inline-flex rounded-full bg-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-900"
                >Не распечатан</span
              ></span
            ><span class="flex min-w-0 flex-col items-start gap-1"
              ><span
                class="block w-fit rounded-full px-2 py-0.5 text-xs font-semibold"
                :class="statusBadgeClass(order)"
                >{{ displayOrderStatus(order.status) }}</span
              ><strong :class="platformClass(orderBusinessPlatform(order))"
                ><PlatformLogo :platform="orderBusinessPlatform(order)" /></strong></span
            ><span class="flex min-w-0 items-center gap-3"
              ><img
                v-if="getOrderPreviewImage(order)"
                :src="getOrderPreviewImage(order)"
                :alt="order.products[0]?.name ?? 'Товар'"
                class="size-10 shrink-0 rounded-lg border border-slate-200 bg-white object-contain"
              /><span class="min-w-0"
                ><span class="block truncate text-sm" @dblclick="trimProductSelection">{{
                  order.products.map((product) => `${product.name} ×${product.quantity}`).join(', ')
                }}</span
                ><span
                  class="mt-1 inline-flex rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600"
                  >Позиций: {{ order.products.length }}</span
                ><span
                  v-if="orderHeaderPaymentLabel(order)"
                  class="ml-2 mt-1 inline-flex items-center rounded-full bg-violet-100 px-2.5 py-1 text-xs font-semibold text-violet-700"
                  >{{ orderHeaderPaymentLabel(order) }}</span
                ><span
                  v-else-if="orderPaymentState(order) === 'paid'"
                  class="ml-2 mt-1 inline-flex items-center gap-1.5 rounded-full bg-violet-100 px-2.5 py-1 text-xs font-semibold text-violet-700"
                >
                  <span
                    v-if="order.delivery.isInstallmentPayment"
                    class="grid size-4 shrink-0 grid-cols-2 gap-[1px] overflow-hidden rounded-[2px] bg-white p-[1px]"
                    aria-hidden="true"
                  ><span class="bg-violet-700"></span><span class="bg-lime-300"></span
                    ><span class="bg-violet-700"></span><span class="bg-violet-700"></span></span>
                  <span
                    v-else
                    class="grid size-4 place-items-center rounded-full bg-emerald-500 text-[10px] font-bold text-white"
                    aria-hidden="true"
                  >О</span>
                  {{ order.delivery.isInstallmentPayment ? 'Оплачено частями' : 'Оплачено' }}
                </span><span
                  v-else-if="orderPaymentLabel(order)"
                  class="ml-2 mt-1 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold"
                  :class="{
                    'bg-rose-50 text-rose-700': orderPaymentState(order) === 'unpaid' || orderPaymentState(order) === 'error',
                    'bg-slate-100 text-slate-600': orderPaymentState(order) === null,
                  }"
                  >
                  <span
                    v-if="order.delivery.isInstallmentPayment && orderPaymentState(order) === 'unpaid'"
                    class="grid size-4 shrink-0 grid-cols-2 gap-[1px] overflow-hidden rounded-[2px] bg-white p-[1px]"
                    aria-hidden="true"
                  ><span class="bg-violet-700"></span><span class="bg-lime-300"></span
                    ><span class="bg-violet-700"></span><span class="bg-violet-700"></span></span>
                  <span
                    v-else-if="isPromPaymentMethod(order.delivery.paymentMethod) && orderPaymentState(order) === 'unpaid'"
                    class="grid size-4 shrink-0 place-items-center rounded-full bg-emerald-500 text-[10px] font-bold text-white"
                    aria-hidden="true"
                  >О</span>
                  {{ orderPaymentLabel(order) }}</span
                ><span
                  v-if="order.delivery.hasWebsiteCommission"
                  class="ml-2 mt-1 inline-flex items-center gap-1 rounded-full bg-violet-100 px-2.5 py-1 text-xs font-medium text-slate-900"
                  ><Globe2 class="size-4" aria-hidden="true" /> Замовлення з сайту</span
                ></span
              ></span
            ><strong
              class="flex self-stretch items-center justify-end whitespace-nowrap border-l border-slate-200 pl-3 text-right tabular-nums"
              ><span class="order-header-money"><span>{{ formatMoney(getOrderAmount(order)).replace(' ₴', '') }}</span><wbr /><span> ₴</span></span></strong
            ><span
              v-if="hasActualFinancialResult(order)"
              class="flex self-stretch flex-col items-end justify-center border-l border-slate-200 pl-3 text-right tabular-nums"
              ><strong class="order-header-money"><span>{{ formatMoney(getActualProfit(order)).replace(' ₴', '') }}</span><wbr /><span> ₴</span></strong>
              <span class="mt-0.5 block whitespace-nowrap text-xs text-slate-500"
                >({{ formatProfitPercent(getActualProfit(order), getOrderAmount(order)) }})</span
              ></span
            ><strong
              v-else
              class="flex self-stretch items-center justify-end border-l border-slate-200 pl-3 text-right tabular-nums"
              >—</strong
            ><span
              class="flex self-stretch flex-col items-end justify-center border-l border-slate-200 pl-3 text-right tabular-nums"
              ><strong class="order-header-money"><span>{{ formatMoney(getPlannedProfit(order)).replace(' ₴', '') }}</span><wbr /><span> ₴</span></strong>
              <span class="mt-0.5 block whitespace-nowrap text-xs text-slate-500"
                >({{ formatProfitPercent(getPlannedProfit(order), getOrderAmount(order)) }})</span
              ></span
            ><span
              class="flex w-fit flex-col items-start gap-1.5 lg:w-full lg:self-stretch lg:justify-center lg:border-l lg:border-slate-200 lg:pl-3"
              ><span
                v-if="isUnopenedNewOrder(order)"
                class="whitespace-nowrap rounded-lg bg-fuchsia-600 px-3 py-1.5 text-[11px] font-black tracking-wide text-white shadow-md ring-2 ring-fuchsia-200"
                >НОВЫЙ ЗАКАЗ</span
              ><span class="relative w-fit lg:w-full"
                ><span
                  class="block w-fit rounded-full px-2.5 py-1 text-xs font-semibold lg:w-full lg:line-clamp-2 lg:leading-5"
                  :class="statusBadgeClass(order)"
                  >{{ deliveryStatusForOrder(order) }}</span
                ><span
                  v-if="order.delivery.trackingStatus?.trim() && order.delivery.trackingEventAt"
                  class="absolute top-full left-1/2 mt-0.5 -translate-x-1/2 whitespace-nowrap text-center text-[10px] leading-none tabular-nums text-black"
                  >{{ formatDeliveryStatusEventAt(order.delivery.trackingEventAt) }}</span
                ></span
              ></span
            ><span class="flex items-center justify-end gap-2"
              ><CarrierLogo
                v-if="carrierLogoKind(order) !== 'generic'"
                :kind="carrierLogoKind(order)"
                :title="displayCarrier(order.delivery.carrier)" />
              <button
                v-if="!isGuest"
                class="grid size-7 place-items-center rounded-md border border-rose-200 bg-white text-sm font-bold text-rose-600 hover:bg-rose-50"
                type="button"
                aria-label="Удалить заказ из CRM"
                @click.stop="deleteOrder(order)"
              >
                <RefreshCw
                  v-if="deletingOrderId === order.id"
                  class="size-4 animate-spin"
                  aria-hidden="true"
                /><Trash2 v-else class="size-4" aria-hidden="true" /></button
            ></span>
          </div>
          <div
            v-if="isOrderExpanded(order)"
            class="grid gap-5 bg-slate-200/80 p-5 lg:grid-cols-[minmax(0,1fr)_21rem]"
          >
            <section :class="{ 'pointer-events-none select-none opacity-75': isGuest }">
              <div class="flex flex-wrap items-center gap-3">
                <span
                  v-if="!isGuest && oneCClipboardText(order.delivery)"
                  class="relative inline-flex items-center"
                >
                  <button
                    class="rounded-lg border px-3 py-1.5 text-sm font-semibold"
                    :class="copiedOneC.has(oneCKey(order))
                      ? 'border-slate-300 bg-slate-100 text-slate-500 hover:bg-slate-200 hover:text-slate-600'
                      : 'border-lime-400 bg-lime-200 text-lime-950 hover:bg-lime-300'"
                    type="button"
                    title="Скопировать строку для 1С"
                    aria-label="Скопировать строку для 1С"
                    @click="copyOneCTemplate(order)"
                  >
                    1С
                  </button>
                  <span
                    v-if="inlineActionNotice?.key === `copy-1c:${order.id}`"
                    class="pointer-events-none absolute top-full left-1/2 z-50 mt-2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2.5 py-1 text-xs font-semibold text-white shadow-lg"
                    >Строка скопирована</span
                  >
                </span>
                <span v-if="!isGuest" class="relative inline-flex items-center">
                  <button
                    class="rounded-lg border px-3 py-1.5 text-sm font-semibold"
                    :class="
                      isSpreadsheetOrderCopied(order)
                        ? 'border-slate-300 bg-slate-100 text-slate-500 hover:bg-slate-200 hover:text-slate-600'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 hover:text-emerald-900'
                    "
                    type="button"
                    title="Скопировать строку для Excel"
                    aria-label="Скопировать строку для Excel"
                    :disabled="isUpdatingSpreadsheetOrderId !== null"
                    @click="copyOrderForSpreadsheet(order)"
                  >
                    Excel
                  </button>
                  <span
                    v-if="inlineActionNotice?.key === `copy-excel:${order.id}`"
                    class="pointer-events-none absolute top-full left-1/2 z-50 mt-2 -translate-x-1/2 whitespace-nowrap rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-semibold text-white shadow-lg"
                    >Строка скопирована</span
                  >
                </span>
                <div class="ml-auto flex flex-wrap items-center justify-end gap-3">
                  <span
                    v-if="returnSignalLabel(order) && !isOrderFullyReturned(order)"
                    class="rounded-lg bg-rose-100 px-3 py-1.5 text-sm font-bold text-rose-800"
                  >
                    {{ returnSignalLabel(order) }} · возврат ожидает принятия
                  </span>
                  <button
                    v-if="!isGuest && hasPhysicalShipmentMovement(order)"
                    :disabled="isSavingReturn"
                    class="rounded-lg border px-3 py-1.5 text-sm font-semibold disabled:opacity-50"
                    :class="
                      returnSignalLabel(order)
                        ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    "
                    type="button"
                    @click="openReturnEditor(order)"
                  >
                    {{
                      isOrderFullyReturned(order) ? 'Изменить принятый возврат' : 'Принять возврат'
                    }}
                  </button>
                  <button
                    v-if="!isGuest && !order.externalId"
                    class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                    type="button"
                    @click="openEditOrderDialog(order)"
                  >
                    Редактировать заказ
                  </button>
                  <button
                    v-if="order.platform === 'Эпицентр' && order.externalId"
                    class="relative rounded-lg border border-blue-200 bg-white px-3 py-1.5 text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:cursor-wait disabled:opacity-60"
                    type="button"
                    :disabled="isSyncingEpicentr"
                    @click="syncEpicentrOrder(order)"
                  >
                    <RefreshCw
                      class="mr-1 inline size-4"
                      :class="{ 'animate-spin': isSyncingEpicentr }"
                      aria-hidden="true"
                    />
                    {{ isSyncingEpicentr ? 'Синхронизация…' : 'Синхронизировать заказ' }}
                    <span
                      v-if="inlineActionNotice?.key === `sync:${order.id}`"
                      class="pointer-events-none absolute top-full left-1/2 z-50 mt-2 -translate-x-1/2 whitespace-nowrap rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-semibold text-white shadow-lg"
                      >Синхронизировано</span
                    >
                  </button>
                  <button
                    v-if="order.platform === 'Пром' && order.externalId"
                    class="relative rounded-lg border border-blue-200 bg-white px-3 py-1.5 text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:cursor-wait disabled:opacity-60"
                    type="button"
                    :disabled="isSyncingProm"
                    @click="syncPromOrder(order)"
                  >
                    <RefreshCw
                      class="mr-1 inline size-4"
                      :class="{ 'animate-spin': isSyncingProm }"
                      aria-hidden="true"
                    />
                    {{ isSyncingProm ? 'Синхронизация…' : 'Синхронизировать заказ' }}
                    <span
                      v-if="inlineActionNotice?.key === `sync:${order.id}`"
                      class="pointer-events-none absolute top-full left-1/2 z-50 mt-2 -translate-x-1/2 whitespace-nowrap rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-semibold text-white shadow-lg"
                      >Синхронизировано</span
                    >
                  </button>
                  <button
                    v-if="order.platform === 'Каста' && order.externalId"
                    class="relative rounded-lg border border-blue-200 bg-white px-3 py-1.5 text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:cursor-wait disabled:opacity-60"
                    type="button"
                    :disabled="isSyncingKasta"
                    @click="syncKastaOrder(order)"
                  >
                    <RefreshCw
                      class="mr-1 inline size-4"
                      :class="{ 'animate-spin': isSyncingKasta }"
                      aria-hidden="true"
                    />
                    {{ isSyncingKasta ? 'Синхронизация…' : 'Синхронизировать заказ' }}
                    <span
                      v-if="inlineActionNotice?.key === `sync:${order.id}`"
                      class="pointer-events-none absolute top-full left-1/2 z-50 mt-2 -translate-x-1/2 whitespace-nowrap rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-semibold text-white shadow-lg"
                      >Синхронизировано</span
                    >
                  </button>
                  <label class="flex items-center gap-2 text-sm text-slate-500"
                    >Статус<select
                      :value="displayOrderStatus(order.status)"
                      class="rounded-lg border px-2 py-1 font-semibold"
                      :class="statusSelectClass(order)"
                      @change="updateOrderStatus(order, ($event.target as HTMLSelectElement).value)"
                    >
                      <option
                        v-for="status in statusOptionsForOrder(order)"
                        :key="status"
                        :value="status"
                      >
                        {{ status }}
                      </option>
                    </select></label
                  >
                  <button
                    v-if="!isGuest"
                    class="grid size-8 shrink-0 place-items-center rounded-lg border hover:border-emerald-200 hover:bg-emerald-50 hover:text-emerald-900"
                    :class="
                      isRepeatOrder(order)
                        ? 'border-orange-400 bg-orange-100 text-orange-800'
                        : 'border-emerald-200 bg-white text-emerald-700'
                    "
                    type="button"
                    title="Повторить заказ"
                    aria-label="Повторить заказ"
                    @click.stop="openRepeatOrderDialog(order)"
                  >
                    <Copy class="size-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
              <section
                v-if="isReturnEditorOpen(order)"
                data-order-card
                class="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-4"
              >
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h4 class="font-semibold text-rose-950">Принять возврат</h4>
                    <p class="mt-1 text-sm text-rose-800">
                      Финансовый возврат будет учтён только после сохранения.
                    </p>
                  </div>
                  <button
                    :disabled="isSavingReturn"
                    class="rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-sm font-semibold text-rose-700 disabled:opacity-50"
                    type="button"
                    @click="acceptWholeReturnDraft(order)"
                  >
                    Принять весь возврат
                  </button>
                </div>
                <div class="mt-3 grid gap-2">
                  <label
                    v-for="product in order.products"
                    :key="product.id"
                    class="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-white px-3 py-2 text-sm"
                  >
                    <span class="min-w-0 font-medium" @dblclick="trimProductSelection">{{ product.name }}</span>
                    <span class="flex items-center gap-2"
                      >Количество возвращено<input
                        v-model="returnDraftQuantities[productReturnKey(order, product)]"
                        :disabled="isSavingReturn"
                        class="w-20 rounded border border-rose-200 px-2 py-1 text-right"
                        inputmode="numeric"
                        type="number"
                        min="0"
                        :max="product.quantity"
                        @keydown.enter.prevent
                      /><span class="text-slate-500">из {{ product.quantity }}</span></span
                    >
                  </label>
                </div>
                <div class="mt-3 flex flex-wrap items-end justify-between gap-3">
                  <label class="text-sm font-medium text-slate-600"
                    >Дата принятия<input
                      v-model="returnDraftDate"
                      :disabled="isSavingReturn"
                      class="mt-1 block rounded border border-rose-200 bg-white px-2 py-1"
                      type="date"
                    />
                  </label>
                  <button
                    :disabled="isSavingReturn"
                    class="rounded-lg bg-rose-700 px-4 py-2 font-semibold text-white disabled:opacity-50"
                    type="button"
                    @click="saveAcceptedReturns(order)"
                  >
                    {{ isSavingReturn ? 'Сохраняем…' : 'Подтвердить принятие возврата' }}
                  </button>
                </div>
              </section>
              <section
                data-order-card
                class="mt-4 rounded-xl border border-slate-300 bg-white px-4 py-3"
              >
                <div class="flex items-start justify-between gap-3">
                  <div class="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
                    <h4 class="mr-2 font-semibold">Данные покупателя</h4>
                    <span
                      ><span class="text-slate-500">Покупатель: </span
                      ><strong>{{ order.customer }}</strong></span
                    >
                    <span
                      ><span class="text-slate-500">Телефон: </span
                      ><strong>{{
                        formatUkrainianPhone(
                          order.platform === 'Пром'
                            ? order.phone
                            : order.phone || order.delivery.recipientPhone,
                        ) || '—'
                      }}</strong></span
                    >
                    <span v-if="order.customerEmail"
                      ><span class="text-slate-500">Email: </span
                      ><strong class="break-all">{{ order.customerEmail }}</strong></span
                    >
                    <span
                      v-if="order.customerComment"
                      class="basis-full border-t border-slate-100 pt-2"
                      ><span class="text-slate-500">Комментарий покупателя: </span
                      ><strong class="whitespace-pre-wrap">{{
                        order.customerComment
                      }}</strong></span
                    >
                  </div>
                </div>
              </section>
              <div class="flex flex-col">
              <div
                data-order-card
                class="mt-4 overflow-visible rounded-xl border border-slate-300 bg-white"
              >
                <div
                  v-for="product in order.products"
                  :key="product.id"
                  class="order-edit flex gap-3 border-b-2 border-slate-300 p-4 last:border-b-0"
                >
                  <div v-if="product.imageUrl" class="group relative z-20 shrink-0">
                    <img
                      :src="product.imageUrl"
                      :alt="product.name"
                      class="size-14 rounded-lg border border-slate-200 bg-white object-contain"
                    />
                    <div
                      class="pointer-events-none absolute bottom-0 left-0 z-30 size-64 rounded-xl border-2 border-indigo-200 bg-white p-1 opacity-0 shadow-2xl transition duration-150 group-hover:opacity-100"
                    >
                      <img
                        :src="product.imageUrl"
                        :alt="product.name"
                        class="size-full max-w-none rounded-lg object-contain"
                      />
                    </div>
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="min-w-0">
                      <strong class="block" @dblclick="trimProductSelection">{{ product.name }}</strong>
                      <div
                        class="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-[2.5rem_5.75rem_2.75rem_3.4rem_3.6rem_3.2rem_3.8rem_8.25rem] sm:justify-end"
                      >
                        <div class="mt-5 flex h-8 items-center justify-center">
                          <button
                            v-if="canLinkProductPrice(order, product)"
                            class="grid size-8 place-items-center rounded-lg border transition"
                            :class="
                              isProductPriceLinked(order, product)
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                : 'border-orange-300 bg-orange-50 text-orange-700 hover:bg-orange-100'
                            "
                            :disabled="isGuest"
                            :title="
                              isProductPriceLinked(order, product)
                                ? 'Товар привязан к себестоимости. Нажмите, чтобы изменить привязку.'
                                : 'Привязать товар к строке себестоимости'
                            "
                            type="button"
                            @click="openProductPriceLink(order, product)"
                          >
                            <Link2 class="size-4" aria-hidden="true" />
                            <span class="sr-only">Привязать себестоимость</span>
                          </button>
                        </div>
                        <p
                          class="mt-5 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-2 text-sm font-semibold text-violet-700"
                          :class="{ invisible: !product.size }"
                        >
                          <span class="text-xs uppercase tracking-wide">Размер</span>
                          <strong class="text-base leading-none text-violet-950">{{
                            product.size
                          }}</strong>
                        </p>
                        <label class="text-xs font-medium text-slate-500"
                          >Кол.<input
                            :value="
                              orderCellValue(`${order.id}-${product.id}-quantity`, product.quantity)
                            "
                            :readonly="editingOrderCell !== `${order.id}-${product.id}-quantity`"
                            class="order-cell-edit mt-1 w-full rounded-lg border border-slate-200 px-2 py-1.5 text-sm font-semibold text-slate-900"
                            type="text"
                            @input="
                              updateOrderNumber(
                                order,
                                product,
                                'quantity',
                                `${order.id}-${product.id}-quantity`,
                                $event,
                              )
                            "
                            @blur="finishOrderCell(`${order.id}-${product.id}-quantity`)"
                            @keydown.enter.prevent="
                              toggleOrderCell(`${order.id}-${product.id}-quantity`, $event)
                            "
                        /></label>
                        <label class="text-xs font-medium text-slate-500"
                          >Цена, ₴<input
                            :value="
                              orderCellValue(`${order.id}-${product.id}-price`, product.price)
                            "
                            :readonly="editingOrderCell !== `${order.id}-${product.id}-price`"
                            class="order-cell-edit mt-1 w-full rounded-lg border border-blue-100 px-2 py-1.5 text-sm font-semibold text-slate-900"
                            :class="{
                              'order-cell-selected':
                                selectedOrderCell === `${order.id}-${product.id}-price`,
                            }"
                            type="text"
                            @click="selectOrderCell(`${order.id}-${product.id}-price`)"
                            @input="
                              updateOrderNumber(
                                order,
                                product,
                                'price',
                                `${order.id}-${product.id}-price`,
                                $event,
                              )
                            "
                            @blur="finishOrderCell(`${order.id}-${product.id}-price`)"
                            @keydown.enter.prevent="
                              toggleOrderCell(`${order.id}-${product.id}-price`, $event)
                            "
                        /></label>
                        <div class="text-xs font-medium text-slate-500">
                          Итого<strong
                            class="mt-1 block rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-sm text-slate-900"
                            >{{ formatNumber(getProductAmount(product)) }}</strong
                          >
                        </div>
                        <label class="text-xs font-medium text-slate-500"
                          ><span
                            class="inline-flex whitespace-nowrap rounded-full bg-emerald-100 px-2 py-0.5 font-bold text-emerald-800"
                            >С/С $</span
                          ><input
                            :value="
                              orderCellValue(
                                `${order.id}-${product.id}-cost-usd`,
                                product.costUsd ?? 0,
                              )
                            "
                            :readonly="editingOrderCell !== `${order.id}-${product.id}-cost-usd`"
                            class="order-cell-edit mt-1 w-full rounded-lg border border-emerald-100 px-2 py-1.5 text-sm font-semibold text-slate-900"
                            inputmode="decimal"
                            type="text"
                            @input="
                              updateOrderNumber(
                                order,
                                product,
                                'costUsd',
                                `${order.id}-${product.id}-cost-usd`,
                                $event,
                              )
                            "
                            @blur="finishOrderCell(`${order.id}-${product.id}-cost-usd`)"
                            @keydown.enter.prevent="
                              toggleOrderCell(`${order.id}-${product.id}-cost-usd`, $event)
                            "
                        /></label>
                        <label class="text-xs font-medium text-slate-500"
                          ><span
                            class="inline-flex whitespace-nowrap rounded-full bg-[#f7e2df] px-2 py-0.5 font-bold text-[#8d4d58]"
                            >С/С ₴</span
                          ><input
                            :value="orderCellValue(`${order.id}-${product.id}-cost`, product.cost)"
                            :readonly="editingOrderCell !== `${order.id}-${product.id}-cost`"
                            class="order-cell-edit mt-1 w-full rounded-lg border border-emerald-100 px-2 py-1.5 text-sm font-semibold text-slate-900"
                            :class="{
                              'border-orange-500 bg-orange-200 ring-1 ring-orange-300':
                                product.cost === 0 && (product.costUsd ?? 0) === 0,
                            }"
                            type="text"
                            @input="
                              updateOrderNumber(
                                order,
                                product,
                                'cost',
                                `${order.id}-${product.id}-cost`,
                                $event,
                              )
                            "
                            @blur="finishOrderCell(`${order.id}-${product.id}-cost`)"
                            @keydown.enter.prevent="
                              toggleOrderCell(`${order.id}-${product.id}-cost`, $event)
                            "
                        /></label>
                        <div class="grid grid-cols-2 gap-1.5">
                          <label class="text-xs font-medium text-slate-500"
                            ><span class="whitespace-nowrap">Роялти, %</span
                            ><input
                              :value="
                                orderCellValue(
                                  `${order.id}-${product.id}-royalty-percent`,
                                  product.royaltyPercent ?? (order.platform === 'Каста' ? 22 : 0),
                                )
                              "
                              :readonly="
                                editingOrderCell !== `${order.id}-${product.id}-royalty-percent`
                              "
                              class="order-cell-edit mt-1 w-full rounded-lg border border-orange-100 px-2 py-1.5 text-sm font-semibold text-slate-900"
                              :class="{
                                'border-orange-500 bg-orange-200 ring-1 ring-orange-300':
                                  order.platform === 'Эпицентр' &&
                                  product.royaltyPercent === undefined,
                              }"
                              inputmode="decimal"
                              type="text"
                              @input="
                                updateProductRoyaltyPercent(
                                  product,
                                  `${order.id}-${product.id}-royalty-percent`,
                                  $event,
                                )
                              "
                              @blur="
                                finishOrderCell(`${order.id}-${product.id}-royalty-percent`, () =>
                                  syncProductRoyaltyAmount(order, product),
                                )
                              "
                              @keydown.enter.prevent="
                                toggleOrderCell(
                                  `${order.id}-${product.id}-royalty-percent`,
                                  $event,
                                  () => syncProductRoyaltyAmount(order, product),
                                )
                              " /></label
                          ><label class="text-xs font-medium text-slate-500"
                            ><span class="whitespace-nowrap">Роялти, ₴</span
                            ><input
                              :value="
                                orderCellValue(
                                  `${order.id}-${product.id}-royalty-amount`,
                                  getProductRoyalty(order, product),
                                )
                              "
                              :readonly="
                                editingOrderCell !== `${order.id}-${product.id}-royalty-amount`
                              "
                              class="order-cell-edit mt-1 w-full rounded-lg border border-orange-100 px-2 py-1.5 text-sm font-semibold text-slate-900"
                              inputmode="decimal"
                              type="text"
                              @input="
                                updateProductRoyaltyAmount(
                                  product,
                                  `${order.id}-${product.id}-royalty-amount`,
                                  $event,
                                )
                              "
                              @blur="
                                finishOrderCell(`${order.id}-${product.id}-royalty-amount`, () =>
                                  syncProductRoyaltyPercent(order, product),
                                )
                              "
                              @keydown.enter.prevent="
                                toggleOrderCell(
                                  `${order.id}-${product.id}-royalty-amount`,
                                  $event,
                                  () => syncProductRoyaltyPercent(order, product),
                                )
                              "
                          /></label>
                        </div>
                      </div>
                      <div class="mt-3 flex flex-wrap items-center gap-2 text-sm">
                        <span
                          v-if="(product.returnedQuantity ?? 0) > 0"
                          class="font-semibold text-rose-700"
                        >
                          Возврат {{ product.returnedQuantity }}/{{ product.quantity }}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <div
                data-order-card
                class="order-edit mt-4 grid grid-cols-2 gap-3 rounded-xl border border-slate-300 bg-white p-4 text-sm sm:grid-cols-3 lg:grid-cols-[1fr_1fr_1fr_5rem_6rem_6.5rem_6.5rem]"
                :class="{ '-order-1': isPromRegistryDraft }"
              >
                <div>
                  <span class="text-slate-500">Итого продажа</span
                  ><strong class="mt-1 block text-base">{{
                    formatMoney(getNetOrderAmount(order))
                  }}</strong>
                  <button
                    type="button"
                    class="mt-2 grid size-8 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
                    :class="{ 'bg-blue-100 text-blue-700': isInternalCommentVisible(order) }"
                    :disabled="isGuest"
                    title="Комментарий к заказу"
                    aria-label="Комментарий к заказу"
                    @click="toggleInternalComment(order)"
                  >
                    <MessageSquare class="size-4" aria-hidden="true" />
                  </button>
                </div>
                <div>
                  <span class="text-slate-500">Итого с/с</span
                  ><strong class="mt-1 block text-base">{{
                    formatMoney(getNetOrderCost(order))
                  }}</strong>
                </div>
                <div>
                  <span class="text-slate-500">Роялти</span
                  ><strong class="mt-1 block text-base">{{
                    formatMoney(getNetRoyalty(order))
                  }}</strong>
                </div>
                <label class="text-slate-500"
                  >Доставка<input
                    :value="orderCellValue(`${order.id}-shipping`, order.shipping)"
                    :readonly="editingOrderCell !== `${order.id}-shipping`"
                    class="order-cell-edit mt-1 block w-full rounded-lg border border-slate-200 px-2 py-1 text-sm font-semibold text-slate-900"
                    inputmode="decimal"
                    type="text"
                    @input="updateOrderFinancial(order, 'shipping', `${order.id}-shipping`, $event)"
                    @blur="finishOrderCell(`${order.id}-shipping`)"
                    @keydown.enter.prevent="toggleOrderCell(`${order.id}-shipping`, $event)"
                  />
                </label>
                <label class="text-slate-500"
                  >Сумма оплаты<input
                    :value="orderCellValue(`${order.id}-payment-amount`, order.paymentAmount ?? 0)"
                    :readonly="editingOrderCell !== `${order.id}-payment-amount`"
                    class="order-cell-edit mt-1 block w-full rounded-lg border px-2 py-1 text-sm font-semibold"
                    :class="[
                        promRegistryFieldClass(order, 'paymentAmount'),
                        {
                          'payment-mismatch':
                            (order.paymentAmount ?? 0) > 0 &&
                            Math.round((order.paymentAmount ?? 0) * 100) !==
                              Math.round(getNetOrderAmount(order) * 100),
                        },
                      ]"
                    inputmode="decimal"
                    type="text"
                    @input="
                      updateOrderFinancial(
                        order,
                        'paymentAmount',
                        `${order.id}-payment-amount`,
                        $event,
                      )
                    "
                    @blur="finishOrderCell(`${order.id}-payment-amount`)"
                    @keydown.enter.prevent="toggleOrderCell(`${order.id}-payment-amount`, $event)"
                /></label>
                <div>
                  <span class="text-slate-500">Экв.</span>
                  <label class="mt-1 flex items-center gap-1 text-slate-500"
                    ><input
                      :value="
                        financialOrderCellValue(
                          `${order.id}-acquiring-percent`,
                          order.acquiringPercent,
                        )
                      "
                      :readonly="editingOrderCell !== `${order.id}-acquiring-percent`"
                      class="order-cell-edit block w-20 rounded-lg border px-2 py-1 text-sm font-semibold"
                      :class="promRegistryFieldClass(order, 'acquiring')"
                      inputmode="decimal"
                      type="text"
                      @input="
                        updateOrderFinancial(
                          order,
                          'acquiringPercent',
                          `${order.id}-acquiring-percent`,
                          $event,
                        )
                      "
                      @blur="
                        finishOrderCell(`${order.id}-acquiring-percent`, () =>
                          syncAcquiringAmount(order),
                        )
                      "
                      @keydown.enter.prevent="
                        toggleOrderCell(`${order.id}-acquiring-percent`, $event, () =>
                          syncAcquiringAmount(order),
                        )
                      "
                    /><span>%</span></label
                  ><label class="mt-1 flex items-center gap-1 text-slate-500"
                    ><input
                      :value="financialOrderCellValue(`${order.id}-acquiring`, order.acquiring)"
                      :readonly="editingOrderCell !== `${order.id}-acquiring`"
                      class="order-cell-edit block w-20 rounded-lg border px-2 py-1 text-sm font-semibold"
                      :class="promRegistryFieldClass(order, 'acquiring')"
                      inputmode="decimal"
                      type="text"
                      @input="
                        updateOrderFinancial(order, 'acquiring', `${order.id}-acquiring`, $event)
                      "
                      @blur="
                        finishOrderCell(`${order.id}-acquiring`, () => syncAcquiringPercent(order))
                      "
                      @keydown.enter.prevent="
                        toggleOrderCell(`${order.id}-acquiring`, $event, () =>
                          syncAcquiringPercent(order),
                        )
                      "
                    /><span>₴</span></label
                  >
                </div>
                <label class="text-slate-500"
                  >Прочее<input
                    :value="
                      financialOrderCellValue(`${order.id}-extra-expenses`, order.extraExpenses)
                    "
                    :readonly="editingOrderCell !== `${order.id}-extra-expenses`"
                    class="order-cell-edit mt-1 inline-block w-20 rounded-lg border border-slate-200 px-2 py-1 text-sm font-semibold text-slate-900"
                    inputmode="decimal"
                    type="text"
                    @input="
                      updateOrderFinancial(
                        order,
                        'extraExpenses',
                        `${order.id}-extra-expenses`,
                        $event,
                      )
                    "
                    @blur="finishOrderCell(`${order.id}-extra-expenses`)"
                    @keydown.enter.prevent="toggleOrderCell(`${order.id}-extra-expenses`, $event)"
                  /><span class="ml-1">₴</span></label
                >
              </div>
              </div>
              <label
                v-if="isInternalCommentVisible(order)"
                data-order-card
                class="order-edit mt-4 block rounded-xl border border-slate-300 bg-white p-4 text-sm text-slate-500"
                >Комментарий к заказу<textarea
                  :value="internalCommentValue(order)"
                  :rows="internalCommentRows(order)"
                  :readonly="isGuest || editingInternalCommentOrderId !== order.id"
                  class="order-cell-edit mt-2 block min-h-0 w-full resize-none rounded-lg border px-3 py-2 text-sm leading-6 text-slate-900 outline-none transition"
                  :class="
                    editingInternalCommentOrderId === order.id
                      ? 'border-blue-400 bg-white'
                      : 'border-slate-200 bg-slate-50'
                  "
                  placeholder="Введите внутренний комментарий"
                  @input="updateInternalCommentDraft(order, $event)"
                  @blur="commitInternalComment(order)"
                  @keydown.enter.prevent="toggleInternalCommentEdit(order)"
                />
                <span v-if="failedComments[internalCommentKey(order)] !== undefined" role="alert" class="text-rose-700">
                  Сохранение не подтверждено. Нажмите Enter для редактирования и ещё раз для повторной отправки.
                </span>
              </label>
            </section>
            <aside
              data-order-card
              class="rounded-xl border-2 border-slate-400 bg-white p-5 shadow-md ring-1 ring-slate-300"
            >
              <div class="flex items-start justify-between gap-3">
                <h3 class="text-lg font-semibold">Доставка</h3>
                <div class="flex flex-wrap items-center justify-end gap-2">
                  <span
                    v-if="order.delivery.isInstallmentPayment"
                    class="inline-flex items-center gap-1.5 rounded-full bg-violet-100 px-2.5 py-1 text-xs font-semibold text-violet-700"
                    ><span
                      class="grid size-4 shrink-0 grid-cols-2 gap-[1px] overflow-hidden rounded-[2px] bg-white p-[1px]"
                      aria-hidden="true"
                      ><span class="bg-violet-700"></span><span class="bg-lime-300"></span
                      ><span class="bg-violet-700"></span><span class="bg-violet-700"></span></span
                    >Оплата частями</span
                  >
                  <span
                    class="rounded-full px-2.5 py-1 text-xs font-semibold"
                    :class="statusBadgeClass(order)"
                    >{{
                      deliveryReturnStatus(
                        order.delivery.trackingStatus,
                        order.delivery.trackingNormalizedStatus,
                        order.delivery.trackingReturnInProgress,
                        isReturnArrivedDelivery(order.delivery),
                      ) || deliveryStatusForOrder(order)
                    }}</span
                  >
                </div>
              </div>
              <div
                v-if="
                  currentReturnTrackingStatus(
                    order.delivery.trackingStatus,
                    order.delivery.trackingNormalizedStatus,
                    order.delivery.trackingReturnInProgress,
                  ) ||
                  returnDestinationLabel(
                    order.delivery.trackingStatus,
                    order.delivery.trackingNormalizedStatus,
                    order.delivery.city,
                    order.delivery.address,
                    hasDeliveryHistory(order.delivery),
                    order.delivery.trackingReturnInProgress,
                  ) ||
                  expectedReturnLabel(
                    order.delivery.trackingStatus,
                    order.delivery.trackingNormalizedStatus,
                    order.delivery.trackingExpectedDeliveryAt,
                    order.delivery.trackingReturnInProgress,
                  )
                "
                class="mt-2 space-y-1 rounded-lg bg-rose-50 px-3 py-2 text-xs"
              >
                <p
                  v-if="
                    currentReturnTrackingStatus(
                      order.delivery.trackingStatus,
                      order.delivery.trackingNormalizedStatus,
                      order.delivery.trackingReturnInProgress,
                    )
                  "
                  class="font-semibold text-slate-800"
                >
                  {{
                    currentReturnTrackingStatus(
                      order.delivery.trackingStatus,
                      order.delivery.trackingNormalizedStatus,
                      order.delivery.trackingReturnInProgress,
                    )
                  }}
                </p>
                <p
                  v-if="
                    returnDestinationLabel(
                      order.delivery.trackingStatus,
                      order.delivery.trackingNormalizedStatus,
                      order.delivery.city,
                      order.delivery.address,
                      hasDeliveryHistory(order.delivery),
                      order.delivery.trackingReturnInProgress,
                    )
                  "
                  class="font-semibold text-rose-800"
                >
                  {{
                    returnDestinationLabel(
                      order.delivery.trackingStatus,
                      order.delivery.trackingNormalizedStatus,
                      order.delivery.city,
                      order.delivery.address,
                      hasDeliveryHistory(order.delivery),
                      order.delivery.trackingReturnInProgress,
                    )
                  }}
                </p>
                <p
                  v-if="
                    expectedReturnLabel(
                      order.delivery.trackingStatus,
                      order.delivery.trackingNormalizedStatus,
                      order.delivery.trackingExpectedDeliveryAt,
                      order.delivery.trackingReturnInProgress,
                    )
                  "
                  class="font-semibold text-slate-600"
                >
                  {{
                    expectedReturnLabel(
                      order.delivery.trackingStatus,
                      order.delivery.trackingNormalizedStatus,
                      order.delivery.trackingExpectedDeliveryAt,
                      order.delivery.trackingReturnInProgress,
                    )
                  }}
                </p>
              </div>
              <dl class="mt-2 text-sm">
                <div class="pb-1">
                  <div class="space-y-0.5 text-center">
                    <dd
                      class="relative flex min-w-0 items-center justify-center gap-2 font-semibold"
                    >
                      <CarrierLogo
                        v-if="carrierLogoKind(order) !== 'generic'"
                        :kind="carrierLogoKind(order)"
                      />
                      <Truck v-else class="size-5 shrink-0 text-slate-500" aria-hidden="true" />
                      <span class="min-w-0">{{ displayCarrier(order.delivery.carrier) }}</span>
                      <button
                        v-if="!isGuest && order.remoteId && order.delivery.ttn"
                        class="relative grid size-5 shrink-0 place-items-center rounded text-emerald-700 hover:bg-emerald-100 hover:text-emerald-900 disabled:cursor-wait disabled:opacity-50"
                        :disabled="isSyncingDelivery || syncingDeliveryOrderId !== null"
                        type="button"
                        title="Обновить доставку"
                        aria-label="Обновить доставку"
                        @click="syncOrderDelivery(order)"
                      >
                        <RefreshCw
                          class="size-3.5"
                          :class="{
                            'animate-spin': syncingDeliveryOrderId === order.remoteId,
                          }"
                          aria-hidden="true"
                        />
                        <span
                          v-if="inlineActionNotice?.key === `delivery-sync:${order.id}`"
                          class="pointer-events-none absolute top-full right-0 z-50 mt-1 whitespace-nowrap rounded-md bg-emerald-700 px-2 py-1 text-xs font-semibold text-white shadow-lg"
                          >Обновлено</span
                        >
                      </button>
                    </dd>
                    <dd
                      class="flex min-w-0 items-center justify-center gap-1 font-semibold text-blue-700"
                    >
                      <span class="text-[10px] font-semibold tracking-wide text-slate-500 uppercase"
                        >Текущая ТТН:</span
                      >
                      <a
                        v-if="trackingUrl(order.delivery)"
                        :href="trackingUrl(order.delivery)"
                        class="grid size-6 shrink-0 place-items-center rounded text-blue-600 hover:bg-blue-100 hover:text-blue-800"
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label="Відкрити відстеження"
                        @click.stop
                      >
                        <ExternalLink class="size-4" aria-hidden="true" />
                      </a>
                      <span class="whitespace-nowrap">{{
                        order.delivery.ttn
                          ? formatDeliveryTtn(order.delivery.carrier, order.delivery.ttn)
                          : '—'
                      }}</span>
                      <button
                        v-if="order.delivery.ttn"
                        class="relative grid size-6 shrink-0 place-items-center rounded text-violet-600 hover:bg-violet-100 hover:text-violet-800"
                        type="button"
                        aria-label="Скопировать номер ТТН"
                        @click="copyTtn(order.delivery, order.id)"
                      >
                        <Copy class="size-4" aria-hidden="true" />
                        <span
                          v-if="inlineActionNotice?.key === `copy-ttn:${order.id}`"
                          class="pointer-events-none absolute top-full right-0 z-50 mt-1 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white shadow-lg"
                          >Скопировано</span
                        >
                      </button>
                    </dd>
                    <dd
                      v-if="canSendOrderLabel(order)"
                      class="mt-2 flex flex-col items-center gap-1"
                    >
                      <button
                        class="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:cursor-wait disabled:opacity-50"
                        type="button"
                        :disabled="isSendingLabelEmail"
                        @click="openOrderLabelEmail(order)"
                      >
                        <Mail class="size-4" aria-hidden="true" />
                        {{
                          isSendingLabelEmail && labelEmailOrderId === order.id
                            ? 'Отправляем…'
                            : labelSentForCurrentTtn(order)
                              ? 'Отправить бирку повторно'
                              : 'Отправить бирку'
                        }}
                      </button>
                      <span
                        v-if="overdueLabelOrders.some((item) => item.remoteId === order.remoteId)"
                        class="text-[11px] font-bold text-amber-800"
                        >Бирка просрочена</span
                      >
                      <span
                        v-if="labelSentForCurrentTtn(order)"
                        class="text-[11px] font-semibold text-emerald-700"
                      >
                        Бирка отправлена
                        {{ formatLabelEmailSentAt(order.delivery.labelEmailSentAt) }}
                      </span>
                      <p
                        v-if="labelEmailInlineError(order.id)"
                        class="max-w-full whitespace-pre-line text-center text-[11px] font-semibold text-red-700"
                      >
                        {{ labelEmailInlineError(order.id) }}
                      </p>
                    </dd>
                    <dd
                      v-if="deliveryWasRedirected(order.delivery)"
                      class="text-xs font-semibold text-violet-700"
                    >
                      Переадресовано
                    </dd>
                  </div>
                </div>
                <div class="grid grid-cols-2 gap-x-4 gap-y-3">
                  <div class="min-w-0">
                    <dt class="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                      Получатель
                    </dt>
                    <dd class="mt-1 break-words font-semibold">{{ order.delivery.recipient }}</dd>
                  </div>
                  <dd class="self-end break-all font-semibold">
                    {{ formatUkrainianPhone(order.delivery.recipientPhone) }}
                  </dd>
                </div>
                <div class="mt-3">
                  <dt class="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                    {{ hasDeliveryHistory(order.delivery) ? 'Сейчас' : 'Адрес' }}
                  </dt>
                  <dd class="mt-1 break-words font-semibold">
                    {{ displayDeliveryAddress(order.delivery.city, order.delivery.address) }}
                  </dd>
                  <details
                    v-if="hasDeliveryHistory(order.delivery)"
                    class="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2"
                  >
                    <summary class="cursor-pointer text-xs font-semibold text-slate-600">
                      Ранее
                    </summary>
                    <div class="mt-2 space-y-2 text-xs text-slate-600">
                      <div
                        v-for="(entry, historyIndex) in previousShipmentHistory(order.delivery)"
                        :key="`${shipmentHistoryIdentity(entry)}:${historyIndex}`"
                        class="border-t border-slate-200 pt-2 first:border-t-0 first:pt-0"
                      >
                        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span class="font-semibold text-slate-800">{{
                            formatDeliveryTtn(order.delivery.carrier, entry.ttn)
                          }}</span>
                          <button
                            class="relative grid size-5 shrink-0 place-items-center rounded text-violet-600 hover:bg-violet-100 hover:text-violet-800"
                            type="button"
                            title="Скопировать ТТН без пробелов"
                            aria-label="Скопировать предыдущую ТТН без пробелов"
                            @click.stop="
                              copyHistoricalTtn(
                                order.delivery,
                                entry.ttn,
                                `copy-history-ttn:${order.id}:${historyIndex}`,
                              )
                            "
                          >
                            <Copy class="size-3.5" aria-hidden="true" />
                            <span
                              v-if="
                                inlineActionNotice?.key ===
                                `copy-history-ttn:${order.id}:${historyIndex}`
                              "
                              class="pointer-events-none absolute top-full left-1/2 z-50 mt-1 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white shadow-lg"
                              >Скопировано</span
                            >
                          </button>
                          <span
                            class="text-[10px] font-semibold tracking-wide text-slate-500 uppercase"
                            >{{ shipmentRelationLabel(entry.relation) }}</span
                          >
                        </div>
                        <div class="mt-0.5 break-words">{{ shipmentHistoryAddress(entry) }}</div>
                      </div>
                      <div v-if="legacyPreviousTtns(order.delivery).length">
                        <span class="font-semibold text-slate-700">{{
                          legacyPreviousTtns(order.delivery).length === 1
                            ? 'Первоначальная ТТН:'
                            : 'Предыдущие ТТН:'
                        }}</span>
                        <span
                          v-for="(ttn, legacyTtnIndex) in legacyPreviousTtns(order.delivery)"
                          :key="`legacy-ttn:${ttn}:${legacyTtnIndex}`"
                          class="ml-1 inline-flex items-center gap-1"
                        >
                          <span>{{ formatDeliveryTtn(order.delivery.carrier, ttn) }}</span>
                          <button
                            class="relative grid size-5 shrink-0 place-items-center rounded text-violet-600 hover:bg-violet-100 hover:text-violet-800"
                            type="button"
                            title="Скопировать ТТН без пробелов"
                            aria-label="Скопировать предыдущую ТТН без пробелов"
                            @click.stop="
                              copyHistoricalTtn(
                                order.delivery,
                                ttn,
                                `copy-legacy-ttn:${order.id}:${legacyTtnIndex}`,
                              )
                            "
                          >
                            <Copy class="size-3.5" aria-hidden="true" />
                            <span
                              v-if="
                                inlineActionNotice?.key ===
                                `copy-legacy-ttn:${order.id}:${legacyTtnIndex}`
                              "
                              class="pointer-events-none absolute top-full left-1/2 z-50 mt-1 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white shadow-lg"
                              >Скопировано</span
                            >
                          </button>
                          <span
                            v-if="legacyTtnIndex < legacyPreviousTtns(order.delivery).length - 1"
                            >,</span
                          >
                        </span>
                      </div>
                      <div v-if="legacyPreviousAddresses(order.delivery).length">
                        <span class="font-semibold text-slate-700">Предыдущие адреса:</span>
                        {{ legacyPreviousAddresses(order.delivery).join(' · ') }}
                      </div>
                    </div>
                  </details>
                </div>
                <div class="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                  <div class="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4">
                    <dt class="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                      Способ оплаты
                    </dt>
                    <dd
                      class="min-w-0 justify-self-end break-words text-right font-semibold"
                      :class="{
                        'text-emerald-600': isDeliveryPaymentPaid(order),
                        'text-rose-600': orderPaymentState(order) === 'error',
                        'text-slate-950':
                          !isDeliveryPaymentPaid(order) && orderPaymentState(order) !== 'error',
                        'rounded-lg border border-slate-200 bg-white px-3 py-1 shadow-sm':
                          isPromPaymentMethod(order.delivery.paymentMethod) ||
                          isDeliveryPaymentPaid(order),
                      }"
                    >
                      {{ displayPaymentMethod(order.delivery.paymentMethod) }}
                    </dd>
                  </div>
                  <p v-if="orderPaymentLabel(order)" class="mt-1 text-right text-sm font-semibold">
                    {{ orderPaymentLabel(order) }}
                  </p>
                  <div class="my-3 border-t border-slate-200"></div>
                  <div class="grid grid-cols-2 gap-4">
                    <div>
                      <dt class="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                        Оценочная стоимость
                      </dt>
                      <dd class="mt-1 whitespace-nowrap font-semibold">
                        {{ formatMoney(getOrderAmount(order)) }}
                      </dd>
                    </div>
                    <div class="text-right">
                      <dt class="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                        Доставка
                      </dt>
                      <dd class="mt-1 whitespace-nowrap font-semibold">
                        {{
                          order.platform === 'Эпицентр' &&
                          order.delivery.deliveryPrice === undefined
                            ? '—'
                            : formatMoney(
                                order.platform === 'Эпицентр'
                                  ? (order.delivery.deliveryPrice ?? 0)
                                  : order.shipping,
                              )
                        }}
                      </dd>
                      <dd v-if="order.platform === 'Эпицентр'" class="text-[11px] text-slate-500">
                        {{
                          order.delivery.isFree === true
                            ? 'Бесплатно для покупателя'
                            : order.delivery.isFree === false
                              ? 'Платно для покупателя'
                              : 'Оплата покупателем неизвестна'
                        }}
                      </dd>
                    </div>
                  </div>
                </div>
              </dl>
              <div v-if="canSyncNovaEpicentr(order)" class="mt-4 flex justify-center">
                <button
                  type="button"
                  :disabled="syncingNovaEpicentrOrderId !== null"
                  class="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-sm font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                  @click="syncNovaEpicentr(order)"
                >
                  {{ syncingNovaEpicentrOrderId === order.remoteId ? 'Передача…' : 'Передать ТТН в Эпицентр' }}
                </button>
              </div>
              <div v-if="canCreateNovaWaybill(order)" class="mt-4 flex justify-center">
                <button
                  type="button"
                  class="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-sm font-semibold text-blue-700 hover:bg-blue-100"
                  @click="openNovaWaybill(order)"
                >
                  Создать ТТН
                </button>
              </div>
            </aside>
          </div>
        </article>
        <button
          v-if="!isSearchPending && searchQuery.trim() && displayedOrders.length < visibleOrders.length"
          class="mb-3 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          type="button"
          @click="searchLimit += 50"
        >
          Показать ещё · {{ visibleOrders.length - displayedOrders.length }}
        </button>
        <p v-if="isSearchPending" class="p-8 text-center text-sm text-slate-500">Поиск…</p>
        <p v-else-if="visibleOrders.length === 0" class="p-8 text-center text-sm text-slate-500">
          Заказы не найдены.
        </p>
        <div v-show="!isPromRegistryView" class="mt-5">
          <RouterLink
            class="inline-flex rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 shadow-sm transition hover:border-emerald-300 hover:text-emerald-800"
            to="/reconciliation"
          >
            Сверка расчётов
          </RouterLink>
        </div>
        <BankBalancesCard
          ref="bankBalancesCard"
          v-show="!isPromRegistryView"
          :caches="bankCaches"
          :total-balance="bankTotalBalance"
        />
        <div
          v-if="isPromRegistryView"
          class="sticky bottom-4 z-10 ml-auto mt-5 flex w-fit max-w-full flex-wrap justify-end gap-3 rounded-2xl border border-violet-200 bg-violet-50/95 p-4 shadow-lg backdrop-blur"
        >
          <button
            v-if="isPromRegistryDraft"
            class="rounded-xl border border-violet-200 bg-white px-4 py-3 text-sm font-semibold text-violet-800 hover:bg-violet-100"
            type="button"
            @click="clearPromRegistry"
          >
            Отменить черновик
          </button>
          <button
            v-if="isPromRegistryDraft"
            class="rounded-xl bg-violet-700 px-4 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-violet-800 disabled:cursor-wait disabled:opacity-60"
            :disabled="isApplyingPromRegistry || promRegistryOrders.length === 0"
            type="button"
            @click="confirmPromRegistryDistribution"
          >
            {{ isApplyingPromRegistry ? 'Сохраняем…' : 'Подтвердить разнесение реестра' }}
          </button>
        </div>
      </section>
    </div>

    <dialog
      ref="orderDialog"
      class="fixed inset-0 m-0 h-dvh max-h-none w-dvw max-w-none overflow-hidden rounded-none border-0 p-0 backdrop:bg-slate-950/35"
      @cancel.prevent="cancelOrderDraft"
    >
      <form
        class="flex h-full min-h-0 flex-col bg-slate-50"
        autocomplete="off"
        novalidate
        @submit.prevent="saveOrderDraft"
      >
        <div
          class="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:px-6 sm:py-4"
        >
          <div class="min-w-0">
            <h2 class="text-xl font-semibold text-slate-900">
              {{ editingManualOrderId === null ? 'Новый заказ' : 'Редактирование заказа' }}
            </h2>
            <p class="mt-1 text-sm text-slate-500">
              Обязательные поля отмечены *. ТТН и данные доставки можно заполнить позже.
            </p>
          </div>
          <button
            class="shrink-0 rounded-lg px-3 py-1 text-2xl leading-none text-slate-500 hover:bg-slate-100"
            type="button"
            aria-label="Закрыть"
            @click="cancelOrderDraft"
          >
            <X class="size-5" aria-hidden="true" />
          </button>
        </div>

        <div class="min-h-0 min-w-0 flex-1 space-y-5 overflow-x-hidden overflow-y-auto p-4 sm:p-6">
          <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 class="text-base font-semibold text-slate-900">Основные данные</h3>
            <div class="mt-4 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              <label class="text-sm font-medium text-slate-700">
                Покупатель *
                <input
                  v-model="orderDraft.customer"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  autocomplete="off"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Телефон покупателя *
                <input
                  v-model="orderDraft.phone"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  inputmode="tel"
                  autocomplete="off"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Площадка
                <select
                  v-model="orderDraft.platform"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  @change="updateDraftPlatform"
                >
                  <option v-for="platform in platformOptions" :key="platform" :value="platform">
                    {{ platform }}
                  </option>
                </select>
              </label>
              <label class="text-sm font-medium text-slate-700">
                Статус
                <select
                  v-model="orderDraft.status"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                >
                  <option
                    v-for="status in statusOptions[orderDraft.platform]"
                    :key="status"
                    :value="status"
                  >
                    {{ status }}
                  </option>
                </select>
              </label>
              <label class="text-sm font-medium text-slate-700">
                Оплата *
                <select
                  v-model="orderDraft.delivery.paymentMethod"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                >
                  <option disabled value="">Выберите способ оплаты</option>
                  <option value="prepayment">Предоплата</option>
                  <option value="pay_on_delivery">Наложенный платёж</option>
                </select>
              </label>
              <label class="text-sm font-medium text-slate-700">
                Дата заказа
                <input
                  :value="/^\d{2}\.\d{2}\.\d{4}$/.test(orderDraft.date) ? orderDraft.date.split('.').reverse().join('-') : orderDraft.date"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  type="date"
                  @input="orderDraft.date = ($event.target as HTMLInputElement).value"
                  @change="repriceOrderDraft"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Время заказа
                <input
                  v-model="orderDraft.time"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  type="time"
                />
              </label>
            </div>
          </section>

          <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <div class="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h3 class="text-base font-semibold text-slate-900">Товары</h3>
                <p class="mt-1 text-xs text-slate-500">
                  Название обязательно. Размер можно оставить пустым.
                </p>
              </div>
            </div>

            <div class="mt-4 space-y-4">
              <div
                v-for="(product, productIndex) in orderDraft.products"
                :key="product.id"
                class="rounded-xl border border-slate-200 bg-slate-50 p-4"
              >
                <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span class="text-sm font-semibold text-slate-700"
                    >Товар {{ productIndex + 1 }}</span
                  >
                  <div class="flex flex-wrap items-center justify-end gap-2">
                    <button
                      class="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-sm font-semibold text-emerald-800 hover:bg-emerald-100"
                      type="button"
                      @click="openDraftPricePicker(product)"
                    >
                      <Link2 class="mr-1 inline size-4" aria-hidden="true" />
                      {{ product.priceItemId ? 'Сменить из цен' : 'Выбрать из цен' }}
                    </button>
                    <button
                      v-if="orderDraft.products.length > 1"
                      class="rounded-lg px-3 py-1.5 text-sm font-medium text-rose-700 hover:bg-rose-50"
                      type="button"
                      @click="removeProduct(product.id)"
                    >
                      <Trash2 class="mr-1 inline size-4" aria-hidden="true" /> Удалить товар
                    </button>
                  </div>
                </div>
                <div class="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                  <label class="text-sm font-medium text-slate-700 lg:col-span-2">
                    Название товара *
                    <input
                      v-model="product.name"
                      class="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-slate-900"
                      autocomplete="off"
                    />
                  </label>
                  <label class="text-sm font-medium text-slate-700">
                    Размер
                    <input
                      v-model="product.size"
                      class="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-slate-900"
                      autocomplete="off"
                    />
                  </label>
                  <label class="text-sm font-medium text-slate-700">
                    Количество *
                    <input
                      v-model.number="product.quantity"
                      min="1"
                      step="1"
                      class="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-slate-900"
                      type="number"
                    />
                  </label>
                  <label class="text-sm font-medium text-slate-700">
                    Цена продажи, ₴ *
                    <input
                      v-model.number="product.price"
                      min="0"
                      step="0.01"
                      class="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-slate-900"
                      type="number"
                    />
                  </label>
                  <label class="text-sm font-medium text-slate-700">
                    Себестоимость в $ (если закупка в долларах)
                    <input
                      :value="formatOrderNumber(product.costUsd ?? 0)"
                      min="0"
                      inputmode="decimal"
                      class="mt-1 w-full rounded-lg border border-emerald-100 bg-white px-3 py-2 text-slate-900"
                      type="text"
                      @input="updateDraftUsdCost(product, $event)"
                    />
                  </label>
                  <label class="text-sm font-medium text-slate-700">
                    Себестоимость в ₴ (если закупка в гривнах) *
                    <input
                      v-model.number="product.cost"
                      min="0"
                      step="0.01"
                      class="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-slate-900"
                      type="number"
                      @input="((product.costUsd = 0), (product.costManual = true))"
                    />
                  </label>
                </div>
              </div>
            </div>
          <div class="mt-4 flex justify-end">
            <button
              class="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800 hover:bg-emerald-100"
              type="button"
              @click="addProduct"
            >
              <Plus class="mr-1 inline size-4" aria-hidden="true" /> Добавить товар
            </button>
          </div>
          </section>
          <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 class="text-base font-semibold text-slate-900">Доставка</h3>
            <p class="mt-1 text-xs text-slate-500">
              Если получатель и его телефон пустые, при сохранении будут использованы данные
              покупателя.
            </p>
            <div class="mt-4 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              <label class="text-sm font-medium text-slate-700">
                Получатель
                <input
                  v-model="orderDraft.delivery.recipient"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  autocomplete="off"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Телефон получателя
                <input
                  v-model="orderDraft.delivery.recipientPhone"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  inputmode="tel"
                  autocomplete="off"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Перевозчик
                <select
                  v-model="orderDraft.delivery.carrier"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                >
                  <option v-for="carrier in carrierOptions" :key="carrier" :value="carrier">
                    {{ carrier }}
                  </option>
                </select>
              </label>
              <label class="text-sm font-medium text-slate-700">
                ТТН
                <input
                  v-model="orderDraft.delivery.ttn"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  autocomplete="off"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Город
                <input
                  v-model="orderDraft.delivery.city"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  autocomplete="off"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Отделение / адрес
                <input
                  v-model="orderDraft.delivery.address"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  autocomplete="off"
                />
              </label>
            </div>
          </section>

          <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 class="text-base font-semibold text-slate-900">Дополнительные расходы</h3>
            <div class="mt-4 grid gap-4 md:grid-cols-2">
              <label class="text-sm font-medium text-slate-700">
                Доставка, ₴
                <input
                  v-model.number="orderDraft.shipping"
                  min="0"
                  step="0.01"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  type="number"
                />
              </label>
              <label class="text-sm font-medium text-slate-700">
                Эквайринг, ₴
                <input
                  v-model.number="orderDraft.acquiring"
                  min="0"
                  step="0.01"
                  class="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-slate-900"
                  type="number"
                />
              </label>
            </div>
          </section>
        </div>

        <div class="shrink-0 border-t border-slate-200 bg-white px-4 py-3 sm:px-6 sm:py-4">
          <p
            v-if="orderDraftError"
            class="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700"
            role="alert"
          >
            {{ orderDraftError }}
          </p>
          <div class="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button
              class="rounded-xl border border-slate-200 bg-white px-5 py-3 font-semibold text-slate-700 hover:bg-slate-50"
              type="button"
              @click="cancelOrderDraft"
            >
              Отмена
            </button>
            <button
              :disabled="isSavingOrderDraft"
              class="rounded-xl bg-emerald-700 px-6 py-3 font-semibold text-white hover:bg-emerald-800 disabled:cursor-wait disabled:opacity-60"
              type="button"
              @click="saveOrderDraft"
            >
              {{
                isSavingOrderDraft
                  ? 'Сохраняем…'
                  : editingManualOrderId === null
                    ? 'Создать заказ'
                    : 'Сохранить изменения'
              }}
            </button>
          </div>
        </div>
      </form>
    </dialog>
    <dialog
      ref="pricePickerDialog"
      aria-labelledby="manual-price-picker-title"
      class="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-3xl overflow-hidden rounded-2xl border border-slate-200 p-0 shadow-2xl backdrop:bg-slate-950/50"
      @cancel.prevent="closeManualPricePicker"
    >
      <div class="flex max-h-[calc(100dvh-2rem)] flex-col bg-white">
        <div class="flex items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="manual-price-picker-title" class="text-lg font-semibold text-slate-900">
              Выбрать товар из цен
            </h2>
            <p class="mt-1 text-xs text-slate-500">
              Название и себестоимость подтянутся в заказ. Количество и цена продажи не изменятся.
            </p>
          </div>
          <button
            class="rounded-lg p-2 text-slate-500 hover:bg-slate-100"
            type="button"
            aria-label="Закрыть выбор товара"
            @click="closeManualPricePicker"
          >
            <X class="size-5" aria-hidden="true" />
          </button>
        </div>
        <div class="border-b border-slate-200 px-5 py-4">
          <label class="block text-sm font-medium text-slate-700">
            Поиск по названию
            <input
              v-model="manualPriceSearch"
              class="mt-2 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900"
              type="search"
              autocomplete="off"
              placeholder="Введите название товара"
              autofocus
            />
          </label>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          <p v-if="isLoadingManualPrices" class="py-5 text-sm text-slate-600" role="status">
            Загружаем цены…
          </p>
          <p
            v-else-if="manualPriceError"
            class="rounded-lg bg-rose-50 px-3 py-3 text-sm text-rose-700"
            role="alert"
          >
            {{ manualPriceError }}
          </p>
          <p v-else-if="!matchingManualPriceItems.length" class="py-5 text-sm text-slate-600">
            Позиции не найдены. Уточните поиск.
          </p>
          <div v-else class="space-y-2">
            <button
              v-for="item in matchingManualPriceItems.slice(0, 100)"
              :key="item.id"
              class="flex w-full items-center justify-between gap-4 rounded-lg border border-slate-200 px-3 py-3 text-left hover:border-emerald-400 hover:bg-emerald-50"
              type="button"
              @click="selectManualPriceItem(item)"
            >
              <span class="min-w-0 break-words text-sm font-medium text-slate-900">
                {{ item.name }}
              </span>
              <span class="shrink-0 text-sm text-slate-600">
                {{ item.usd === null ? `${item.costUah ?? 0} ₴` : `${item.usd} $` }}
              </span>
            </button>
            <p v-if="matchingManualPriceItems.length > 100" class="py-2 text-xs text-slate-500">
              Показаны первые 100 из {{ matchingManualPriceItems.length }}. Уточните поиск.
            </p>
          </div>
        </div>
      </div>
    </dialog>
    <PrintRegistry
      v-if="printRegistryMode"
      :orders="printRegistryOrders"
      :mode="printRegistryMode"
      :busy="isUpdatingPrintRegistry || isPreparingPrintRegistry || isCheckingRegistryTtn"
      :checkingTtn="isCheckingRegistryTtn"
      :ttnProgress="registryTtnProgress"
      :ttnMessage="registryTtnMessage"
      :missingTtnCount="missingPrintRegistryTtnCount"
      :hasNewOrders="hasNewPrintRegistryOrders"
      @checkTtn="checkPrintRegistryTtn"
      @refreshOrders="refreshPrintRegistry(true)"
      @close="closePrintRegistry"
      @markPrinted="markPrintRegistryPrinted"
      @showHistory="showPrintRegistryHistory"
      @showDraft="showCurrentPrintRegistry"
      @checkedChange="handlePrintCheckedChange"
      @checkAll="handlePrintCheckAll"
      @restore="restorePrintedOrder"
      @restoreUnchecked="restoreUncheckedPrintedOrders"
    />
  </div>
  <NovaWaybillDialog
    v-if="novaWaybillOrder"
    :order="novaWaybillOrder"
    @close="novaWaybillOrder = null"
    @created="handleNovaWaybillCreated"
  />
</template>

<style scoped>
.order-edit .order-cell-edit[readonly]:focus {
  outline: none;
  background-color: #dbeafe;
  box-shadow: 0 0 0 2px #60a5fa;
}

.order-edit .order-cell-edit.order-cell-selected:focus {
  outline: none;
  background-color: #dbeafe;
  box-shadow: 0 0 0 2px #60a5fa;
}
</style>
