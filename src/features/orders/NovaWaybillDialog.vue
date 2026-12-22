<script setup lang="ts">
import { ref, onMounted, reactive, computed } from 'vue'
import { supabase } from '@/lib/supabase'
import { useStorage } from '@vueuse/core'
import type { Order } from './types'
import { getNetOrderAmount } from './financials'
import NovaWarehousePicker from './NovaWarehousePicker.vue'

interface NovaPerson {
  Ref: string
  Description: string
  Phones?: string
}
const props = defineProps<{ order: Order }>()
const emit = defineEmits<{ close: []; created: [ttn: string] }>()
const orderId = props.order.remoteId ?? ''
const defaultSenderPhone = '+380685655552'
const defaultSenderCity = 'Циркуни'
const defaultSenderAddress = 'Відділення №1 (до 200 кг на одне місце): вул. Соборна, 24/1'
const lastSender = useStorage('specmarket-nova-sender', {
  sender: '',
  contact: '',
  city: '',
  warehouse: '',
  cityName: '',
  warehouseNumber: '',
})
const senderCityName = ref('')
const senderWarehouseNumber = ref('')
const cost = Math.round(getNetOrderAmount(props.order) * 100) / 100
const isCod = /pay_on_delivery|postpayment|cash_on_delivery|cod|налож|післяплат/i.test(
  props.order.delivery.paymentMethod ?? '',
)
const [recipientLastName = '', recipientFirstName = '', ...recipientMiddleName] = (
  props.order.delivery.recipient || props.order.customer
)
  .trim()
  .split(/\s+/)
const draft = reactive({
  sender: '',
  contact: '',
  senderPhone: defaultSenderPhone,
  senderCity: '',
  senderWarehouse: '',
  recipientCity: '',
  recipientWarehouse: '',
  recipientLastName,
  recipientFirstName,
  recipientMiddleName: recipientMiddleName.join(' '),
  recipientPhone: props.order.delivery.recipientPhone || props.order.phone,
  cost,
  cod: isCod ? Math.max(0, cost - (props.order.paymentAmount ?? 0)) : 0,
  payer: props.order.delivery.isFree === true ? 'Sender' : 'Recipient',
  paymentMethod: props.order.delivery.isFree === true ? 'NonCash' : 'Cash',
  weight: '',
  length: '',
  width: '',
  height: '',
  description: 'Товари',
})
const senders = ref<NovaPerson[]>([])
const contacts = ref<NovaPerson[]>([])
const isBusy = ref(false)
const errorMessage = ref('')
const canCreate = computed(
  () =>
    !!(
      draft.sender &&
      draft.contact &&
      draft.senderPhone &&
      draft.senderCity &&
      draft.senderWarehouse &&
      draft.recipientCity &&
      draft.recipientWarehouse &&
      draft.recipientLastName.trim() &&
      draft.recipientFirstName.trim() &&
      draft.recipientPhone &&
      draft.cost > 0 &&
      draft.cod >= 0 &&
      draft.cod <= draft.cost &&
      Number(draft.weight) > 0 &&
      Number(draft.length) > 0 &&
      Number(draft.width) > 0 &&
      Number(draft.height) > 0 &&
      draft.description.trim()
    ),
)
async function invoke(action: string, fields: Record<string, unknown> = {}) {
  if (!supabase) throw new Error('Supabase недоступен.')
  const { data, error } = await supabase.functions.invoke('create-nova-waybill', {
    body: { orderId, action, ...fields },
  })
  if (error || !data?.ok)
    throw new Error(data?.message ?? error?.message ?? 'Не удалось выполнить запрос.')
  return data
}
function handleContact() {
  draft.senderPhone =
    contacts.value.find((person) => person.Ref === draft.contact)?.Phones || defaultSenderPhone
}
async function loadContacts() {
  draft.contact = ''
  draft.senderPhone = defaultSenderPhone
  contacts.value = []
  if (!draft.sender) return
  isBusy.value = true
  errorMessage.value = ''
  try {
    contacts.value = (await invoke('contacts', { sender: draft.sender })).rows
    const matching = contacts.value.filter((person) =>
      (person.Phones ?? '').replace(/\D/g, '').includes(defaultSenderPhone.slice(-9)),
    )
    const remembered = contacts.value.find((person) => person.Ref === lastSender.value.contact)
    if (matching.length === 1 && matching[0]) {
      draft.contact = matching[0].Ref
    } else if (remembered || contacts.value.length === 1) {
      draft.contact = (remembered ?? contacts.value[0])?.Ref ?? ''
    }
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'Ошибка загрузки контактов.'
  } finally {
    isBusy.value = false
  }
}
onMounted(async () => {
  isBusy.value = true
  try {
    senders.value = (await invoke('senders')).rows
    const remembered = senders.value.find((person) => person.Ref === lastSender.value.sender)
    if (remembered || (senders.value.length === 1 && senders.value[0])) {
      draft.sender = (remembered ?? senders.value[0])?.Ref ?? ''
      await loadContacts()
    }
    if (!senders.value.length) errorMessage.value = 'В кабинете Новой почты нет отправителей.'
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'Ошибка загрузки отправителей.'
  } finally {
    isBusy.value = false
  }
})
function handleSenderWarehouse(
  city: string,
  warehouse: string,
  cityName: string,
  warehouseNumber: string,
) {
  draft.senderCity = city
  draft.senderWarehouse = warehouse
  senderCityName.value = cityName
  senderWarehouseNumber.value = warehouseNumber
}
function handleRecipientWarehouse(city: string, warehouse: string) {
  draft.recipientCity = city
  draft.recipientWarehouse = warehouse
}
async function handleCreate() {
  if (!canCreate.value || isBusy.value) return
  isBusy.value = true
  errorMessage.value = ''
  try {
    const result = await invoke('create', { ...draft })
    lastSender.value = {
      sender: draft.sender,
      contact: draft.contact,
      city: draft.senderCity,
      warehouse: draft.senderWarehouse,
      cityName: senderCityName.value,
      warehouseNumber: senderWarehouseNumber.value,
    }
    emit('created', result.ttn)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'Не удалось создать ТТН.'
  } finally {
    isBusy.value = false
  }
}
</script>
<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-[100] grid place-items-center bg-slate-950/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nova-waybill-title"
    >
      <form
        class="max-h-[95vh] w-full max-w-3xl space-y-4 overflow-y-auto rounded-2xl bg-white p-5 text-slate-950 shadow-xl"
        @submit.prevent="handleCreate"
      >
        <h2 id="nova-waybill-title" class="text-lg font-bold">
          Создать ТТН Новой почты · {{ order.displayNumber ?? order.id }}
        </h2>
        <fieldset :disabled="isBusy" class="space-y-4">
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="text-sm"
              >Отправитель
              <select
                v-model="draft.sender"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
                @change="loadContacts"
              >
                <option value="" disabled>Выберите отправителя</option>
                <option v-for="person in senders" :key="person.Ref" :value="person.Ref">
                  {{ person.Description }}
                </option>
              </select>
            </label>
            <label class="text-sm"
              >Контакт отправителя
              <select
                v-model="draft.contact"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
                @change="handleContact"
              >
                <option value="" disabled>Выберите контакт</option>
                <option v-for="person in contacts" :key="person.Ref" :value="person.Ref">
                  {{ person.Description }}
                </option>
              </select>
            </label>
            <label class="text-sm"
              >Телефон отправителя<input
                v-model="draft.senderPhone"
                required
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
                type="tel"
            /></label>
            <label class="text-sm"
              >Фамилия получателя
              <input
                v-model="draft.recipientLastName"
                required
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
              />
            </label>
            <label class="text-sm"
              >Имя получателя
              <input
                v-model="draft.recipientFirstName"
                required
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
              />
            </label>
            <label class="text-sm"
              >Отчество получателя
              <input
                v-model="draft.recipientMiddleName"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
              />
            </label>
            <label class="text-sm"
              >Телефон получателя<input
                v-model="draft.recipientPhone"
                required
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
                type="tel"
            /></label>
          </div>
          <p class="text-sm">
            Адрес из заказа — {{ order.delivery.city }}, {{ order.delivery.address }}
          </p>
          <div class="grid gap-3 sm:grid-cols-2">
            <NovaWarehousePicker
              :order-id="orderId"
              :initial-city="defaultSenderCity"
              :initial-address="defaultSenderAddress"
              label="Отделение отправления"
              @selected="handleSenderWarehouse"
            />
            <NovaWarehousePicker
              :order-id="orderId"
              :initial-city="order.delivery.city"
              :initial-address="order.delivery.address"
              label="Отделение получения"
              @selected="handleRecipientWarehouse"
            />
          </div>
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <label class="text-sm"
              >Вес, кг<input
                v-model="draft.weight"
                required
                type="number"
                step="0.01"
                min="0.01"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
            /></label>
            <label class="text-sm"
              >Длина, см<input
                v-model="draft.length"
                required
                type="number"
                step="0.1"
                min="0.1"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
            /></label>
            <label class="text-sm"
              >Ширина, см<input
                v-model="draft.width"
                required
                type="number"
                step="0.1"
                min="0.1"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
            /></label>
            <label class="text-sm"
              >Высота, см<input
                v-model="draft.height"
                required
                type="number"
                step="0.1"
                min="0.1"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
            /></label>
          </div>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="text-sm"
              >Объявленная стоимость, грн<input
                v-model.number="draft.cost"
                required
                type="number"
                min="0.01"
                step="0.01"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
            /></label>
            <label class="text-sm"
              >Наложенный платёж, грн<input
                v-model.number="draft.cod"
                required
                type="number"
                min="0"
                :max="draft.cost"
                step="0.01"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
            /></label>
            <label class="text-sm"
              >Плательщик доставки<select
                v-model="draft.payer"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
              >
                <option value="Recipient">Получатель</option>
                <option value="Sender">Отправитель</option>
              </select></label
            >
            <label class="text-sm"
              >Оплата доставки<select
                v-model="draft.paymentMethod"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
              >
                <option value="Cash">Наличными</option>
                <option value="NonCash">Безналично</option>
              </select></label
            >
            <label class="text-sm sm:col-span-2"
              >Описание груза<input
                v-model="draft.description"
                required
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
            /></label>
          </div>
        </fieldset>
        <p v-if="errorMessage" class="rounded-lg bg-red-50 p-3 text-sm font-semibold text-red-700">
          {{ errorMessage }}
        </p>
        <div class="flex justify-end gap-3">
          <button
            type="button"
            :disabled="isBusy"
            class="rounded-lg border border-slate-300 px-4 py-2 disabled:opacity-50"
            @click="emit('close')"
          >
            Отмена
          </button>
          <button
            type="submit"
            :disabled="isBusy || !canCreate"
            class="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50"
          >
            {{ isBusy ? 'Подождите…' : 'Создать ТТН' }}
          </button>
        </div>
      </form>
    </div>
  </Teleport>
</template>
