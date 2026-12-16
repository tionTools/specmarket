<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useIntervalFn } from '@vueuse/core'
import type { Order } from '@/features/orders/types'
import { supabase } from '@/lib/supabase'

const props = defineProps<{ orders: Order[]; enabled: boolean }>()
const emit = defineEmits<{ applied: [id: string] }>()
type Receipt = { id: string; amount: number; description: string; comment: string }
const receipts = ref<Receipt[]>([])
const selected = ref<Receipt>()
const query = ref('')
const error = ref('')
const busy = ref(false)
let request = 0

async function load() {
  if (!supabase || !props.enabled) return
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
useIntervalFn(load, 60_000)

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
      const label = [order.displayNumber ?? order.orderNumber ?? order.id, order.customer].join(
        ' · ',
      )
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
      return search || exact ? [{ id: order.remoteId, label, alreadyPaid, exact }] : []
    })
    .sort((a, b) => Number(b.exact) - Number(a.exact))
    .slice(0, 20)
})

function choose(receipt: Receipt) {
  selected.value = receipt
  query.value = ''
  error.value = ''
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
        <button
          v-for="order in candidates"
          :key="order.id"
          class="block w-full rounded border px-2 py-1 text-left"
          type="button"
          :disabled="busy"
          @click="apply(order.id)"
        >
          {{ order.alreadyPaid ? 'Связать с внесённой оплатой' : 'Провести оплату' }} ·
          {{ order.label }}
        </button>
      </div>
    </div>
  </details>
</template>
