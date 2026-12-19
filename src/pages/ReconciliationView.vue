<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useNow } from '@vueuse/core'
import { useRouter } from 'vue-router'
import { ArrowLeft, ChevronDown } from '@lucide/vue'

import ReconciliationHistoryTable from '@/features/reconciliation/ReconciliationHistoryTable.vue'
import {
  calculateReconciliationComparison,
  reconciliationReserveUsd,
} from '@/features/reconciliation/calculations'
import type { Reconciliation } from '@/features/reconciliation/types'
import {
  currencyRateForDate,
  localDateKey,
  type CurrencyRateRow,
} from '@/features/prices/currencyRates'
import { supabase } from '@/lib/supabase'

type SupplierPayment = {
  id: string
  paid_at: string
  amount_uah: number
  supplier_rate: number
  debt_usd: number
  debt_uah: number
  note: string | null
  created_at: string
}

const router = useRouter()
const reconciliations = ref<Reconciliation[]>([])
const payments = ref<SupplierPayment[]>([])
const isSupplierPaymentsExpanded = ref(false)
const currencyRates = ref<CurrencyRateRow[]>([])
const today = useNow({ interval: 60_000 })
const usdRate = computed(() =>
  currencyRateForDate(currencyRates.value, localDateKey(today.value), 0),
)
const currentCostUsd = ref(0)
const currentCostUah = ref(0)
const isGuest = ref(false)
const isLoading = ref(true)
const isSaving = ref(false)
const notice = ref('')
const error = ref('')
const reconciliationError = ref('')
const paymentError = ref('')

const initialDate = ref(localDateKey())
const initialDebtUsd = ref('')
const initialDebtUah = ref('')
const paymentDate = ref(new Date().toISOString().slice(0, 10))
const paymentTransferredUah = ref('')
const paymentSupplierRate = ref('')
const paymentDebtUsd = ref('')
const paymentDebtUah = ref('')
const paymentNote = ref('')
const accountingUsd = ref('')
const accountingUah = ref('')
const reserveUsd = ref('')
const reserveUah = ref('')
const adjustmentUsd = ref('')
const adjustmentUah = ref('')

function parsedNumber(value: string) {
  const normalized = value.trim().replace(/\s/g, '').replace(',', '.')
  if (!normalized) return null
  const result = Number(normalized)
  return Number.isFinite(result) ? result : null
}

function numberValue(value: string) {
  return parsedNumber(value) ?? 0
}

function committedNumericValue(value: string) {
  const parsed = parsedNumber(value)
  return parsed === null ? value : String(parsed).replace('.', ',')
}

const reconciliationTabOrder = [
  'reconciliation-accounting-usd',
  'reconciliation-accounting-uah',
  'reconciliation-reserve-usd',
  'reconciliation-reserve-uah',
  'reconciliation-adjustment-usd',
  'reconciliation-adjustment-uah',
] as const

function moveReconciliationFocus(event: KeyboardEvent) {
  const current = event.currentTarget as HTMLElement | null
  if (!current?.id) return
  const currentIndex = reconciliationTabOrder.indexOf(
    current.id as (typeof reconciliationTabOrder)[number],
  )
  if (currentIndex < 0) return
  const nextId = reconciliationTabOrder[currentIndex + (event.shiftKey ? -1 : 1)]
  if (!nextId) return
  const next = document.getElementById(nextId)
  if (!(next instanceof HTMLInputElement)) return
  event.preventDefault()
  next.focus()
}

const paymentDraftDebtUsd = computed(() =>
  paymentDebtUsd.value.trim() ? parsedNumber(paymentDebtUsd.value) : 0,
)
const paymentDraftSupplierRate = computed(() => {
  if (paymentDraftDebtUsd.value === 0) return 0
  const rate = parsedNumber(paymentSupplierRate.value)
  return rate !== null && rate > 0 ? rate : null
})

function suggestedPaymentDebtUah() {
  const amount = parsedNumber(paymentTransferredUah.value)
  const supplierRate = paymentDraftSupplierRate.value
  const debtUsd = paymentDraftDebtUsd.value
  if (amount === null || supplierRate === null || debtUsd === null) return null
  return amount - debtUsd * supplierRate
}

watch([paymentTransferredUah, paymentSupplierRate, paymentDebtUsd], () => {
  const remainder = suggestedPaymentDebtUah()
  paymentDebtUah.value =
    remainder === null ? '' : String(Number(remainder.toFixed(2))).replace('.', ',')
})

watch([adjustmentUsd, usdRate], () => {
  if (!adjustmentUsd.value.trim()) return
  const usd = parsedNumber(adjustmentUsd.value)
  if (usd === null || usdRate.value <= 0) return
  adjustmentUah.value = String(Number((-usd * usdRate.value).toFixed(2))).replace('.', ',')
})

function money(value: number) {
  return new Intl.NumberFormat('uk-UA', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}

function paymentEquivalent(
  payment: Pick<SupplierPayment, 'supplier_rate' | 'debt_usd' | 'debt_uah'>,
) {
  return Number(payment.debt_usd) * Number(payment.supplier_rate) + Number(payment.debt_uah)
}

function reconciliationTotal(item: Reconciliation) {
  return (
    Number(item.crm_balance_usd_after_adjustment) * Number(item.usd_rate) +
    Number(item.crm_balance_uah_after_adjustment)
  )
}

function accountingTotalForHistory(item: Reconciliation) {
  return Number(item.accounting_usd) * Number(item.usd_rate) + Number(item.accounting_uah)
}

function dateTime(value: string) {
  return new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' }).format(
    new Date(value),
  )
}

const initialCheckpoint = computed(
  () => reconciliations.value.find((item) => item.kind === 'initial') ?? null,
)
const latestReconciliation = computed(
  () => reconciliations.value.find((item) => item.kind === 'reconciliation') ?? null,
)
const financialCheckpoint = computed(() => latestReconciliation.value ?? initialCheckpoint.value)
const paidDebt = computed(() => {
  const checkpoint = financialCheckpoint.value
  if (!checkpoint) return { usd: 0, uah: 0 }
  return payments.value
    .filter((payment) => payment.created_at > checkpoint.created_at)
    .reduce(
      (total, payment) => ({
        usd: total.usd + Number(payment.debt_usd),
        uah: total.uah + Number(payment.debt_uah),
      }),
      { usd: 0, uah: 0 },
    )
})
const myDebtUsd = computed(() => {
  const checkpoint = financialCheckpoint.value
  if (!checkpoint) return 0
  return (
    Number(checkpoint.crm_balance_usd_after_adjustment) +
    (currentCostUsd.value - Number(checkpoint.cost_snapshot_usd)) -
    paidDebt.value.usd
  )
})
const myDebtUah = computed(() => {
  const checkpoint = financialCheckpoint.value
  if (!checkpoint) return 0
  return (
    Number(checkpoint.crm_balance_uah_after_adjustment) +
    (currentCostUah.value - Number(checkpoint.cost_snapshot_uah)) -
    paidDebt.value.uah
  )
})
const myNumber = computed(() => myDebtUsd.value * usdRate.value + myDebtUah.value)
const accountingTotal = computed(
  () => numberValue(accountingUsd.value) * usdRate.value + numberValue(accountingUah.value),
)
const myDebtUsdAfterAdjustment = computed(() => myDebtUsd.value + numberValue(adjustmentUsd.value))
const myDebtUahAfterAdjustment = computed(() => myDebtUah.value + numberValue(adjustmentUah.value))
const myNumberAfterAdjustment = computed(
  () => myDebtUsdAfterAdjustment.value * usdRate.value + myDebtUahAfterAdjustment.value,
)
const comparison = computed(() =>
  calculateReconciliationComparison({
    accountingUsd: numberValue(accountingUsd.value),
    accountingUah: numberValue(accountingUah.value),
    reserveUsd: numberValue(reserveUsd.value),
    reserveUah: numberValue(reserveUah.value),
    myDebtUsdAfterAdjustment: myDebtUsdAfterAdjustment.value,
    myDebtUahAfterAdjustment: myDebtUahAfterAdjustment.value,
    usdRate: usdRate.value,
  }),
)
const accountingForComparison = computed(() => comparison.value.accountingForComparison)
const paymentDraftEquivalent = computed(
  () =>
    numberValue(paymentDebtUsd.value) * numberValue(paymentSupplierRate.value) +
    numberValue(paymentDebtUah.value),
)
const paymentDraftDifference = computed(
  () => numberValue(paymentTransferredUah.value) - paymentDraftEquivalent.value,
)
const paymentDraftHasDifference = computed(() => {
  const amount = parsedNumber(paymentTransferredUah.value)
  const supplierRate = paymentDraftSupplierRate.value
  const debtUsd = paymentDraftDebtUsd.value
  const debtUah = parsedNumber(paymentDebtUah.value)
  return (
    amount !== null &&
    supplierRate !== null &&
    debtUsd !== null &&
    debtUah !== null &&
    Math.abs(paymentDraftDifference.value) > 0.01
  )
})
const hasAccountingInput = computed(() =>
  Boolean(accountingUsd.value.trim() || accountingUah.value.trim()),
)
const discrepancyUsd = computed(() =>
  hasAccountingInput.value ? comparison.value.discrepancyUsd : null,
)
const discrepancyUah = computed(() =>
  hasAccountingInput.value ? comparison.value.discrepancyUah : null,
)
const discrepancy = computed(() =>
  hasAccountingInput.value ? comparison.value.discrepancyTotalUah : null,
)
const history = computed(() => reconciliations.value)

async function load() {
  if (!supabase) {
    error.value = 'Нет настроек Supabase в опубликованной версии сайта.'
    isLoading.value = false
    return
  }
  const { data: session } = await supabase.auth.getSession()
  if (!session.session) {
    await router.replace('/')
    return
  }
  isGuest.value = session.session.user.email?.toLowerCase() === 'guest@gmail.com'
  const [ratesResult, reconciliationsResult, paymentsResult, totalsResult] = await Promise.all([
    supabase
      .from('crm_currency_rates')
      .select('effective_from, rate')
      .eq('currency', 'USD')
      .order('effective_from', { ascending: false }),
    supabase.from('crm_reconciliations').select('*').order('created_at', { ascending: false }),
    supabase.from('crm_supplier_payments').select('*').order('paid_at', { ascending: false }),
    supabase.rpc('get_crm_current_cost_totals'),
  ])
  if (
    ratesResult.error ||
    reconciliationsResult.error ||
    paymentsResult.error ||
    totalsResult.error
  ) {
    error.value = [
      ratesResult.error,
      reconciliationsResult.error,
      paymentsResult.error,
      totalsResult.error,
    ]
      .flatMap((item) => (item ? [item.message] : []))
      .join(' ')
    isLoading.value = false
    return
  }
  currencyRates.value = (ratesResult.data ?? []).map((row) => ({
    effective_from: String(row.effective_from),
    rate: Number(row.rate),
  }))
  reconciliations.value = (reconciliationsResult.data ?? []).map((item) => ({
    ...item,
    kind: item.kind as Reconciliation['kind'],
    reserve_usd: reconciliationReserveUsd(item.reserve_usd),
  })) as Reconciliation[]
  payments.value = paymentsResult.data ?? []
  const currentCosts = (totalsResult.data ?? {}) as { usd?: number; uah?: number }
  currentCostUsd.value = Number(currentCosts.usd ?? 0)
  currentCostUah.value = Number(currentCosts.uah ?? 0)
  isLoading.value = false
}

async function saveInitialBalance() {
  if (!supabase || isGuest.value || initialCheckpoint.value) return
  const debtUsd = parsedNumber(initialDebtUsd.value)
  const debtUah = parsedNumber(initialDebtUah.value)
  const initialUsdRate = currencyRateForDate(currencyRates.value, initialDate.value, 0)
  if (
    !initialDate.value ||
    debtUsd === null ||
    debtUah === null ||
    debtUsd < 0 ||
    debtUah < 0 ||
    initialUsdRate <= 0
  ) {
    error.value = 'Укажите дату и начальный долг в USD и гривне.'
    return
  }
  isSaving.value = true
  error.value = ''
  const { error: saveError } = await supabase.from('crm_reconciliations').insert({
    kind: 'initial',
    reconciled_at: new Date(`${initialDate.value}T12:00:00`).toISOString(),
    usd_rate: initialUsdRate,
    crm_balance_usd_before_adjustment: debtUsd,
    crm_balance_uah_before_adjustment: debtUah,
    crm_balance_usd_after_adjustment: debtUsd,
    crm_balance_uah_after_adjustment: debtUah,
    crm_balance_before_adjustment: debtUsd * initialUsdRate + debtUah,
    crm_balance_after_adjustment: debtUsd * initialUsdRate + debtUah,
    cost_snapshot_usd: currentCostUsd.value,
    cost_snapshot_uah: currentCostUah.value,
  })
  isSaving.value = false
  if (saveError) {
    error.value = saveError.message
    return
  }
  notice.value = 'Начальный долг и snapshot себестоимости в двух валютах зафиксированы.'
  await load()
}

async function addPayment() {
  reconciliationError.value = ''
  const amount = parsedNumber(paymentTransferredUah.value)
  const supplierRate = paymentDraftSupplierRate.value
  const debtUsd = paymentDraftDebtUsd.value
  const debtUah = parsedNumber(paymentDebtUah.value)
  if (
    !supabase ||
    isGuest.value ||
    !initialCheckpoint.value ||
    !paymentDate.value ||
    amount === null ||
    supplierRate === null ||
    debtUsd === null ||
    debtUah === null ||
    amount <= 0 ||
    debtUsd < 0 ||
    debtUah < 0 ||
    (debtUsd === 0 && debtUah === 0)
  ) {
    paymentError.value =
      'Укажите дату, перечисленную сумму и закрытую часть долга. Для долга в USD укажите курс поставщика.'
    return
  }
  isSaving.value = true
  paymentError.value = ''
  const { error: saveError } = await supabase.from('crm_supplier_payments').insert({
    paid_at: paymentDate.value,
    amount_uah: amount,
    supplier_rate: supplierRate,
    debt_usd: debtUsd,
    debt_uah: debtUah,
    note: paymentNote.value.trim() || null,
  })
  isSaving.value = false
  if (saveError) {
    paymentError.value = saveError.message
    return
  }
  paymentTransferredUah.value = ''
  paymentSupplierRate.value = ''
  paymentDebtUsd.value = ''
  paymentDebtUah.value = ''
  paymentNote.value = ''
  notice.value = 'Платёж поставщику добавлен. Валютные остатки пересчитаны.'
  await load()
}

async function deletePayment(payment: SupplierPayment) {
  if (
    !supabase ||
    isGuest.value ||
    isSaving.value ||
    !window.confirm(
      `Удалить платёж поставщику от ${payment.paid_at} на ${money(Number(payment.amount_uah))} грн?`,
    )
  )
    return
  isSaving.value = true
  const { error: deleteError } = await supabase
    .from('crm_supplier_payments')
    .delete()
    .eq('id', payment.id)
  isSaving.value = false
  if (deleteError) {
    error.value = deleteError.message
    return
  }
  notice.value = 'Платёж удалён. Валютные остатки пересчитаны.'
  await load()
}

async function deleteLatestReconciliation() {
  const reconciliation = latestReconciliation.value
  if (
    !supabase ||
    isGuest.value ||
    isSaving.value ||
    !reconciliation ||
    !window.confirm('Удалить последнюю сверку и вернуться к предыдущей точке отсчёта?')
  )
    return
  isSaving.value = true
  const { error: deleteError } = await supabase
    .from('crm_reconciliations')
    .delete()
    .eq('id', reconciliation.id)
    .eq('kind', 'reconciliation')
  isSaving.value = false
  if (deleteError) {
    error.value = deleteError.message
    return
  }
  notice.value = 'Последняя сверка удалена. Предыдущая точка снова используется для расчёта.'
  await load()
}

async function saveReconciliation() {
  paymentError.value = ''
  if (!supabase || isGuest.value || !initialCheckpoint.value) return
  if (!hasAccountingInput.value || discrepancy.value === null) {
    reconciliationError.value = 'Введите доллары 1С или гривну 1С перед фиксацией сверки.'
    return
  }
  const accountingUsdValue = accountingUsd.value.trim() ? parsedNumber(accountingUsd.value) : 0
  const accountingUahValue = accountingUah.value.trim() ? parsedNumber(accountingUah.value) : 0
  const reserveUsdValue = reserveUsd.value.trim() ? parsedNumber(reserveUsd.value) : 0
  const reserveUahValue = reserveUah.value.trim() ? parsedNumber(reserveUah.value) : 0
  const adjustmentUsdValue = adjustmentUsd.value.trim() ? parsedNumber(adjustmentUsd.value) : 0
  const adjustmentUahValue = adjustmentUah.value.trim() ? parsedNumber(adjustmentUah.value) : 0
  if (
    accountingUsdValue === null ||
    accountingUahValue === null ||
    reserveUsdValue === null ||
    reserveUahValue === null ||
    adjustmentUsdValue === null ||
    adjustmentUahValue === null ||
    usdRate.value <= 0
  ) {
    reconciliationError.value = 'Проверьте числовые значения и текущий курс CRM.'
    return
  }
  isSaving.value = true
  reconciliationError.value = ''
  const { error: saveError } = await supabase.from('crm_reconciliations').insert({
    kind: 'reconciliation',
    usd_rate: usdRate.value,
    accounting_usd: accountingUsdValue,
    accounting_uah: accountingUahValue,
    accounting_total: accountingTotal.value,
    reserve_usd: reserveUsdValue,
    reserve_uah: reserveUahValue,
    crm_balance_before_adjustment: myNumber.value,
    adjustment_usd: adjustmentUsdValue,
    adjustment_uah: adjustmentUahValue,
    crm_balance_after_adjustment: myNumberAfterAdjustment.value,
    crm_balance_usd_before_adjustment: myDebtUsd.value,
    crm_balance_uah_before_adjustment: myDebtUah.value,
    crm_balance_usd_after_adjustment: myDebtUsdAfterAdjustment.value,
    crm_balance_uah_after_adjustment: myDebtUahAfterAdjustment.value,
    discrepancy_uah: discrepancy.value,
    cost_snapshot_usd: currentCostUsd.value,
    cost_snapshot_uah: currentCostUah.value,
  })
  isSaving.value = false
  if (saveError) {
    reconciliationError.value = saveError.message
    return
  }
  accountingUsd.value = ''
  accountingUah.value = ''
  reserveUsd.value = ''
  reserveUah.value = ''
  adjustmentUsd.value = ''
  adjustmentUah.value = ''
  notice.value = 'Сверка зафиксирована. Итоговое сальдо стало новой точкой отсчёта.'
  await load()
}

onMounted(() => {
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
  void load()
})
</script>

<template>
  <main class="min-h-screen bg-slate-50 p-5 text-slate-900 sm:p-8">
    <div class="mx-auto max-w-6xl">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p class="text-xs font-bold tracking-[0.2em] text-emerald-700">SPECMARKET CRM</p>
          <h1 class="mt-2 text-3xl font-semibold">Сверка расчётов</h1>
        </div>
        <button
          class="rounded-xl border border-slate-300 bg-white px-4 py-2 font-semibold"
          @click="router.push('/')"
        >
          <ArrowLeft class="mr-1 inline size-4" aria-hidden="true" /> К заказам
        </button>
      </div>

      <p
        v-if="error"
        class="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
      >
        {{ error }}
      </p>
      <p v-if="isLoading" class="mt-5 text-sm text-slate-500">Загружаем сверку…</p>

      <template v-else>
        <section
          v-if="!initialCheckpoint"
          class="mt-5 max-w-xl rounded-2xl border border-amber-200 bg-amber-50 p-5 shadow-sm"
        >
          <h2 class="text-lg font-bold text-amber-950">Начальное сальдо</h2>
          <p class="mt-1 text-sm text-amber-900">
            Это разовая точка отсчёта. Себестоимости CRM в USD и гривне сохранятся отдельно.
          </p>
          <div class="mt-4 grid gap-3 sm:grid-cols-2">
            <label class="text-sm font-medium"
              >Дата<input
                v-model="initialDate"
                :disabled="isGuest || isSaving"
                class="mt-1 block w-full rounded-lg border border-amber-200 bg-white px-3 py-2"
                type="date"
            /></label>
            <label class="text-sm font-medium"
              >Долг поставщику, USD<input
                v-model="initialDebtUsd"
                :disabled="isGuest || isSaving"
                class="mt-1 block w-full rounded-lg border border-amber-200 bg-white px-3 py-2"
                inputmode="decimal"
                placeholder="0,00"
                @keydown.enter.prevent="initialDebtUsd = committedNumericValue(initialDebtUsd)"
            /></label>
            <label class="text-sm font-medium"
              >Долг поставщику, грн<input
                v-model="initialDebtUah"
                :disabled="isGuest || isSaving"
                class="mt-1 block w-full rounded-lg border border-amber-200 bg-white px-3 py-2"
                inputmode="decimal"
                placeholder="0,00"
                @keydown.enter.prevent="initialDebtUah = committedNumericValue(initialDebtUah)"
            /></label>
          </div>
          <button
            :disabled="isGuest || isSaving"
            class="mt-4 rounded-xl bg-amber-700 px-4 py-2.5 font-semibold text-white disabled:opacity-50"
            @click="saveInitialBalance"
          >
            {{ isSaving ? 'Сохраняем…' : 'Зафиксировать начальное сальдо' }}
          </button>
        </section>

        <template v-else>
          <section class="mt-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <div class="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 class="text-lg font-bold">Текущий долг</h2>
                <p class="mt-1 text-sm text-slate-500">
                  Курс берётся из раздела «Цены». Snapshot себестоимостей ведётся отдельно в USD и
                  гривне.
                </p>
              </div>
              <strong class="rounded-xl bg-emerald-50 px-3 py-2 text-emerald-900"
                >Моя сумма: {{ money(myNumber) }} грн</strong
              >
            </div>
            <div class="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div class="grid content-start gap-3">
                <p class="text-xs font-bold uppercase tracking-wide text-slate-400">Параметры</p>
                <label class="text-sm font-medium text-slate-600"
                  >Курс<input
                    :value="money(usdRate)"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
              </div>

              <div class="grid content-start gap-3">
                <p class="text-xs font-bold uppercase tracking-wide text-slate-400">Доллары</p>
                <label class="text-sm font-medium text-slate-600"
                  >Мои доллары<input
                    :value="money(myDebtUsd)"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Доллары 1С<input
                    id="reconciliation-accounting-usd"
                    v-model="accountingUsd"
                    :disabled="isGuest"
                    class="mt-1 block w-full rounded-lg border border-blue-300 bg-blue-50 px-3 py-2 font-semibold text-blue-950 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    inputmode="decimal"
                    placeholder="0,00"
                    @keydown.enter.prevent="accountingUsd = committedNumericValue(accountingUsd)"
                    @keydown.tab="moveReconciliationFocus"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Бронь USD<input
                    id="reconciliation-reserve-usd"
                    v-model="reserveUsd"
                    :disabled="isGuest"
                    class="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2"
                    inputmode="decimal"
                    placeholder="0,00"
                    @keydown.enter.prevent="reserveUsd = committedNumericValue(reserveUsd)"
                    @keydown.tab="moveReconciliationFocus"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Сторно USD<input
                    id="reconciliation-adjustment-usd"
                    v-model="adjustmentUsd"
                    :disabled="isGuest"
                    class="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2"
                    inputmode="decimal"
                    placeholder="+/- 0,00"
                    @keydown.enter.prevent="adjustmentUsd = committedNumericValue(adjustmentUsd)"
                    @keydown.tab="moveReconciliationFocus"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >USD после сторно<input
                    :value="money(myDebtUsdAfterAdjustment)"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
              </div>

              <div class="grid content-start gap-3">
                <p class="text-xs font-bold uppercase tracking-wide text-slate-400">Гривна</p>
                <label class="text-sm font-medium text-slate-600"
                  >Моя гривна<input
                    :value="money(myDebtUah)"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Гривна 1С<input
                    id="reconciliation-accounting-uah"
                    v-model="accountingUah"
                    :disabled="isGuest"
                    class="mt-1 block w-full rounded-lg border border-blue-300 bg-blue-50 px-3 py-2 font-semibold text-blue-950 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    inputmode="decimal"
                    placeholder="0,00"
                    @keydown.enter.prevent="accountingUah = committedNumericValue(accountingUah)"
                    @keydown.tab="moveReconciliationFocus"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Бронь грн<input
                    id="reconciliation-reserve-uah"
                    v-model="reserveUah"
                    :disabled="isGuest"
                    class="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2"
                    inputmode="decimal"
                    placeholder="0,00"
                    @keydown.enter.prevent="reserveUah = committedNumericValue(reserveUah)"
                    @keydown.tab="moveReconciliationFocus"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Сторно грн<input
                    id="reconciliation-adjustment-uah"
                    v-model="adjustmentUah"
                    :disabled="isGuest"
                    class="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2"
                    inputmode="decimal"
                    placeholder="+/- 0,00"
                    @keydown.enter.prevent="adjustmentUah = committedNumericValue(adjustmentUah)"
                    @keydown.tab="moveReconciliationFocus"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Гривна после сторно<input
                    :value="money(myDebtUahAfterAdjustment)"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
              </div>

              <div class="grid content-start gap-3">
                <p class="text-xs font-bold uppercase tracking-wide text-slate-400">Итого</p>
                <label class="text-sm font-medium text-slate-600"
                  >Моя сумма в грн<input
                    :value="money(myNumber)"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Всего 1С<input
                    :value="hasAccountingInput ? money(accountingTotal) : '—'"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >Моя сумма после сторно<input
                    :value="money(myNumberAfterAdjustment)"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
                <label class="text-sm font-medium text-slate-600"
                  >1С для сверки<input
                    :value="hasAccountingInput ? money(accountingForComparison) : '—'"
                    readonly
                    class="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 font-semibold text-slate-700"
                /></label>
              </div>
            </div>
            <h3 class="mt-5 text-base font-bold">Новая сверка</h3>
            <div
              class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 p-4"
            >
              <strong v-if="hasAccountingInput"
                >Не сходится: USD {{ money(discrepancyUsd ?? 0) }} · грн
                {{ money(discrepancyUah ?? 0) }} · итого {{ money(discrepancy ?? 0) }} грн</strong
              >
              <strong v-else class="text-slate-500">Введите данные 1С</strong>
              <button
                :disabled="isGuest || isSaving || !hasAccountingInput"
                class="rounded-xl bg-emerald-700 px-4 py-2.5 font-semibold text-white disabled:opacity-50"
                @click="saveReconciliation"
              >
                {{ isSaving ? 'Сохраняем…' : 'Зафиксировать сверку' }}
              </button>
            </div>
          </section>

          <p
            v-if="notice && !reconciliationError && !paymentError"
            role="status"
            class="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
          >
            {{ notice }}
          </p>
          <p
            v-if="reconciliationError || paymentError"
            role="alert"
            class="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
          >
            {{ reconciliationError || paymentError }}
          </p>
          <section class="mt-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2>
              <button
                class="flex items-center gap-2 text-sm font-semibold text-slate-700 hover:text-slate-950"
                type="button"
                :aria-expanded="isSupplierPaymentsExpanded"
                @click="isSupplierPaymentsExpanded = !isSupplierPaymentsExpanded"
              >
                <span>Платежи поставщику</span>
                <ChevronDown
                  class="size-4 transition-transform"
                  :class="{ 'rotate-180': isSupplierPaymentsExpanded }"
                  aria-hidden="true"
                />
              </button>
            </h2>
            <div v-if="isSupplierPaymentsExpanded">
              <div class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <input
                  v-model="paymentDate"
                  :disabled="isGuest || isSaving"
                  class="rounded-lg border border-slate-300 px-3 py-2"
                  type="date"
                  aria-label="Дата платежа"
                />
                <input
                  v-model="paymentTransferredUah"
                  :disabled="isGuest || isSaving"
                  class="rounded-lg border border-slate-300 px-3 py-2"
                  inputmode="decimal"
                  placeholder="Перечислено, грн"
                  @keydown.enter.prevent="
                    paymentTransferredUah = committedNumericValue(paymentTransferredUah)
                  "
                />
                <input
                  v-model="paymentSupplierRate"
                  :disabled="isGuest || isSaving"
                  class="rounded-lg border border-slate-300 px-3 py-2"
                  inputmode="decimal"
                  placeholder="Курс поставщика"
                  @keydown.enter.prevent="
                    paymentSupplierRate = committedNumericValue(paymentSupplierRate)
                  "
                />
                <input
                  v-model="paymentDebtUsd"
                  :disabled="isGuest || isSaving"
                  class="rounded-lg border border-slate-300 px-3 py-2"
                  inputmode="decimal"
                  placeholder="Закрыто USD"
                  @keydown.enter.prevent="paymentDebtUsd = committedNumericValue(paymentDebtUsd)"
                />
                <input
                  v-model="paymentDebtUah"
                  :disabled="isGuest || isSaving"
                  class="rounded-lg border border-slate-300 px-3 py-2"
                  inputmode="decimal"
                  placeholder="Закрыто грн (авто, можно изменить)"
                  @keydown.enter.prevent="paymentDebtUah = committedNumericValue(paymentDebtUah)"
                />
                <input
                  v-model="paymentNote"
                  :disabled="isGuest || isSaving"
                  class="rounded-lg border border-slate-300 px-3 py-2"
                  placeholder="Номер счёта или комментарий"
                />
              </div>
              <div
                class="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-600"
              >
                <span
                  >Расчётный эквивалент: {{ money(paymentDraftEquivalent) }} грн · разница:
                  {{ money(paymentDraftDifference) }} грн</span
                >
                <p v-if="paymentDraftHasDifference" class="w-full font-semibold text-amber-700">
                  Внимание: распределение отличается от перечисленной суммы на
                  {{ money(Math.abs(paymentDraftDifference)) }} грн. Сохранение разрешено.
                </p>
                <button
                  :disabled="isGuest || isSaving"
                  class="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 font-semibold text-emerald-800 disabled:opacity-50"
                  @click="addPayment"
                >
                  Добавить
                </button>
              </div>
              <div v-if="payments.length" class="mt-4 divide-y divide-slate-200 text-sm">
                <div
                  v-for="payment in payments"
                  :key="payment.id"
                  class="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <span>{{ payment.paid_at }}</span
                  ><strong>Перечислено: {{ money(Number(payment.amount_uah)) }} грн</strong
                  ><span class="text-slate-600">Курс: {{ money(Number(payment.supplier_rate)) }}</span
                  ><span class="text-slate-600"
                    >Закрыто: ${{ money(Number(payment.debt_usd)) }} +
                    {{ money(Number(payment.debt_uah)) }} грн</span
                  ><span class="text-slate-600"
                    >Экв.: {{ money(paymentEquivalent(payment)) }} грн · Δ
                    {{ money(Number(payment.amount_uah) - paymentEquivalent(payment)) }} грн</span
                  ><span class="min-w-0 flex-1 text-slate-500">{{ payment.note || '—' }}</span>
                  <button
                    v-if="!isGuest"
                    :disabled="isSaving"
                    class="rounded-lg px-2 py-1 text-rose-700 hover:bg-rose-50"
                    @click="deletePayment(payment)"
                  >
                    Удалить
                  </button>
                </div>
              </div>
              <p v-else class="mt-4 text-sm text-slate-500">Платежей поставщику пока нет.</p>
            </div>
          </section>

          <section class="mt-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 class="text-lg font-bold">История сверок</h2>
            <ReconciliationHistoryTable
              :history="history"
              :guest="isGuest"
              :saving="isSaving"
              :latest-id="latestReconciliation?.id"
              :money="money"
              :date-time="dateTime"
              :reconciliation-total="reconciliationTotal"
              :accounting-total-for-history="accountingTotalForHistory"
              @delete-latest="deleteLatestReconciliation"
            />
          </section>
        </template>
      </template>
    </div>
  </main>
</template>
