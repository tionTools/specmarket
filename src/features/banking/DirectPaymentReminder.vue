<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useClipboard, useIntervalFn } from '@vueuse/core'
import type { Order } from '@/features/orders/types'
import { supabase } from '@/lib/supabase'

const props = defineProps<{ orders: Order[]; enabled: boolean }>()
const emit = defineEmits<{ applied: [id: string]; openOrder: [id: string] }>()
type Receipt = { id: string; amount: number; description: string; comment: string }
const receipts = ref<Receipt[]>([])
const selected = ref<Receipt>()
const selectedOrderId = ref<string>()
const query = ref('')
const error = ref('')
const busy = ref(false)
const { copy, copied, text: copiedNumber } = useClipboard()
let request = 0
const kyivHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Kyiv',
  hour: '2-digit',
  hourCycle: 'h23',
})

async function load() {
  if (!supabase || !props.enabled) return
  const hour = Number(kyivHour.format(new Date()))
  if (hour < 8 || hour >= 23) return
  const current = ++request
  const { data, error: failure } = await supabase.rpc('crm_direct_monobank_receipts')
  if (current !== request) return
  if (failure) {
    error.value = 'Не удалось загрузить неразнесённые оплаты.'
    return
  }
  receipts.value = data ?? []
}

watch(
  () => props.enabled,
  (enabled) => {
    if (enabled) void load()
    else {
      ++request
      receipts.value = []
      selected.value = undefined
    }
  },
  { immediate: true },
)
useIntervalFn(load, 60 * 60_000)

const cents = (amount: number) => Math.round(amount * 100)
watch(
  () => [receipts.value, props.orders] as const,
  async ([pending, orders]) => {
    if (!props.enabled || busy.value || selected.value || !supabase) return
    for (const receipt of pending) {
      if (pending.filter((other) => cents(other.amount) === cents(receipt.amount)).length !== 1)
        continue
      const paid = orders.filter(
        (order) => order.remoteId && cents(order.paymentAmount ?? 0) === cents(receipt.amount),
      )
      const id = paid.length === 1 ? paid[0]?.remoteId : undefined
      if (!id) continue
      const { error: failure } = await supabase.rpc('crm_apply_direct_monobank_payment', {
        p_receipt_id: receipt.id,
        p_order_id: id,
        p_link_only: true,
      })
      if (!failure) receipts.value = receipts.value.filter((entry) => entry.id !== receipt.id)
    }
  },
)
const money = new Intl.NumberFormat('ru-UA', { style: 'currency', currency: 'UAH' })
const candidates = computed(() => {
  const receipt = selected.value
  if (!receipt) return []
  const search = query.value.trim().toLowerCase()
  return props.orders
    .flatMap((order) => {
      if (!order.remoteId || /скасовано|отмен|cancel|returned|возврат/i.test(order.status))
        return []
      const number = String(order.displayNumber ?? order.orderNumber ?? order.id)
      const label = [number, order.customer].join(' · ')
      if (search && !label.toLowerCase().includes(search)) return []
      const paid = cents(order.paymentAmount ?? 0)
      const amount = cents(receipt.amount)
      const total = cents(
        order.products.reduce(
          (sum, item) =>
            sum + item.price * Math.max(0, item.quantity - (item.returnedQuantity ?? 0)),
          0,
        ),
      )
      const alreadyPaid = paid === amount
      if (total <= 0 || (!alreadyPaid && total - paid < amount)) return []
      const exact = alreadyPaid || total - paid === amount
      return search || exact ? [{ id: order.remoteId, label, number, alreadyPaid, exact }] : []
    })
    .sort((a, b) => Number(b.exact) - Number(a.exact))
    .slice(0, 20)
})

function choose(receipt: Receipt) {
  selected.value = receipt
  selectedOrderId.value = undefined
  query.value = ''
  error.value = ''
}

function selectOrder(id: string, event: Event) {
  if (!(event.target instanceof HTMLInputElement)) return
  selectedOrderId.value = event.target.checked ? id : undefined
  if (event.target.checked) emit('openOrder', id)
}

async function apply(id: string, linkOnly = false) {
  const receipt = selected.value
  if (!supabase || !receipt || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const { error: failure } = await supabase.rpc('crm_apply_direct_monobank_payment', {
      p_receipt_id: receipt.id,
      p_order_id: id,
      p_link_only: linkOnly,
    })
    if (failure) {
      error.value = failure.message
      return
    }
    ++request
    receipts.value = receipts.value.filter((entry) => entry.id !== receipt.id)
    selected.value = undefined
    emit('applied', id)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <details
    v-if="enabled && (receipts.length || error)"
    class="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-slate-900"
  >
    <summary class="cursor-pointer font-semibold">
      Неразнесённые оплаты · {{ receipts.length }}
    </summary>
    <p v-if="error" class="mt-2 text-rose-700" role="alert">{{ error }}</p>
    <div v-for="receipt in receipts" :key="receipt.id" class="mt-2 rounded-lg bg-white p-2">
      <div class="flex flex-wrap items-center gap-2">
        <span class="grow">{{ receipt.description }} · {{ money.format(receipt.amount) }}</span>
        <button
          class="rounded border px-2 py-1"
          type="button"
          :disabled="busy"
          @click="choose(receipt)"
        >
          Привязать к заказу
        </button>
      </div>
      <p class="text-xs text-slate-600">{{ receipt.comment }}</p>
      <div v-if="selected?.id === receipt.id" class="mt-2 space-y-1">
        <input
          v-model="query"
          class="w-full rounded border px-2 py-1"
          aria-label="Поиск заказа"
          placeholder="Номер заказа или покупатель"
        />
        <p v-if="!candidates.length" class="text-slate-600">
          Введите номер заказа или имя покупателя.
        </p>
        <div
          v-for="order in candidates"
          :key="order.id"
          class="flex flex-wrap items-center gap-2 rounded border border-emerald-200 px-2 py-1"
        >
          <div class="flex grow items-center gap-2">
            <input
              type="checkbox"
              class="accent-emerald-600"
              :checked="selectedOrderId === order.id"
              :aria-label="`Выбрать заказ №${order.number}`"
              :disabled="busy"
              @change="selectOrder(order.id, $event)"
            />
            <span class="select-text">{{ order.label }}</span>
          </div>
          <button class="text-blue-700 underline" type="button" @click="copy(order.number)">
            {{ copied && copiedNumber === order.number ? 'Скопировано' : 'Копировать номер' }}
          </button>
          <button
            class="text-blue-700 underline"
            type="button"
            @click="emit('openOrder', order.id)"
          >
            Открыть заказ
          </button>
          <button
            v-if="selectedOrderId === order.id"
            class="rounded bg-emerald-700 px-2 py-1 text-white disabled:opacity-60"
            type="button"
            :disabled="busy"
            @click="apply(order.id)"
          >
            {{ order.alreadyPaid ? 'Связать с внесённой оплатой' : 'Подтвердить оплату' }}
          </button>
        </div>
      </div>
    </div>
  </details>
</template>
