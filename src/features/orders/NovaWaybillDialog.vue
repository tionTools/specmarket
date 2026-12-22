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
  canPaymentControl?: boolean | null
}
const props = defineProps<{ order: Order }>()
const emit = defineEmits<{
  close: []
  created: [ttn: string, epicentrSynced?: boolean, epicentrMessage?: string]
}>()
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
const recipientParts = (props.order.delivery.recipient || props.order.customer).trim().split(/\s+/)
const [first = '', second = '', ...recipientMiddleName] = recipientParts
const manualTwoPartName = !props.order.externalId && recipientParts.length === 2
const recipientFirstName = manualTwoPartName ? first : second
const recipientLastName = manualTwoPartName ? second : first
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
const selectedSender = computed(() => senders.value.find((person) => person.Ref === draft.sender))
function senderPaymentLabel(person: NovaPerson) {
  if (person.canPaymentControl === true) return 'контроль оплаты доступен'
  if (person.canPaymentControl === false) return 'контроль оплаты недоступен'
  return 'контроль оплаты не проверен'
}
const isBusy = ref(false)
const errorMessage = ref('')
const validationErrors = computed(() => {
  const errors: string[] = []
  const positive = (value: unknown) => Number.isFinite(Number(value)) && Number(value) > 0
  const validPhone = (value: string) =>
    /^380\d{9}$/.test(value.replace(/\D/g, '').replace(/^0/, '380'))
  if (!draft.sender) errors.push('Выберите отправителя')
  if (Number(draft.cod) > 0 && selectedSender.value?.canPaymentControl === false)
    errors.push('Выберите отправителя с подключённым контролем оплаты')
  if (!draft.contact) errors.push('Выберите контакт отправителя')
  if (!validPhone(draft.senderPhone)) errors.push('Проверьте телефон отправителя')
  if (!draft.senderCity || !draft.senderWarehouse) errors.push('Выберите отделение отправления')
  if (!draft.recipientCity || !draft.recipientWarehouse) errors.push('Выберите отделение получения')
  if (!draft.recipientLastName.trim()) errors.push('Введите фамилию получателя')
  if (!draft.recipientFirstName.trim()) errors.push('Введите имя получателя')
  if (!validPhone(draft.recipientPhone)) errors.push('Проверьте телефон получателя')
  if (!positive(draft.cost)) errors.push('Введите объявленную стоимость')
  if (
    !Number.isFinite(Number(draft.cod)) ||
    Number(draft.cod) < 0 ||
    Number(draft.cod) > Number(draft.cost)
  ) {
    errors.push('Проверьте сумму контроля оплаты')
  }
  if (!positive(draft.weight)) errors.push('Введите вес в килограммах')
  if (!positive(draft.length)) errors.push('Введите длину упаковки')
  if (!positive(draft.width)) errors.push('Введите ширину упаковки')
  if (!positive(draft.height)) errors.push('Введите высоту упаковки')
  if (!draft.description.trim()) errors.push('Введите описание груза')
  return errors
})
const hasAttemptedCreate = ref(false)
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
    const rows: NovaPerson[] = (await invoke('contacts', { sender: draft.sender })).rows
    const matchesPhone = (person: NovaPerson) =>
      (person.Phones ?? '').replace(/\D/g, '').includes(defaultSenderPhone.slice(-9))
    const unique = new Map<string, NovaPerson>()
    for (const person of rows) {
      const name = person.Description.trim().replace(/\s+/g, ' ').toLowerCase()
      const current = unique.get(name)
      if (!current || (!matchesPhone(current) && matchesPhone(person))) {
        unique.set(name, person)
      }
    }
    contacts.value = [...unique.values()]
    const matching = contacts.value.filter(matchesPhone)
    const remembered = contacts.value.find((person) => person.Ref === lastSender.value.contact)
    if (matching.length === 1 && matching[0]) {
      draft.contact = matching[0].Ref
    } else if (remembered || contacts.value.length === 1) {
      draft.contact = (remembered ?? contacts.value[0])?.Ref ?? ''
    }
    if (!contacts.value.length)
      errorMessage.value = 'В кабинете Новой почты нет контакта отправителя.'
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
    const eligible = senders.value.filter((person) => person.canPaymentControl === true)
    const candidates = eligible.length ? eligible : senders.value
    const remembered = candidates.find((person) => person.Ref === lastSender.value.sender)
    if (remembered || candidates.length === 1) {
      draft.sender = (remembered ?? candidates[0])?.Ref ?? ''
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
  if (isBusy.value) return
  hasAttemptedCreate.value = true
  errorMessage.value = ''
  if (validationErrors.value.length) return
  isBusy.value = true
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
    emit('created', result.ttn, result.epicentrSynced, result.epicentrMessage)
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
        novalidate
        @submit.prevent="handleCreate"
      >
        <h2 id="nova-waybill-title" class="text-lg font-bold">
          Создать ТТН Новой почты · {{ order.displayNumber ?? order.id }}
        </h2>
        <fieldset :disabled="isBusy" class="space-y-4">
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="text-sm"
              >Отправитель
              <div
                v-if="senders.length === 1"
                class="mt-1 w-full rounded-lg border border-slate-300 bg-slate-50 p-2"
              >
                {{ senders[0]?.Description }}
              </div>
              <select
                v-else
                v-model="draft.sender"
                class="mt-1 w-full rounded-lg border border-slate-300 p-2"
                @change="loadContacts"
              >
                <option value="" disabled>Выберите отправителя</option>
                <option v-for="person in senders" :key="person.Ref" :value="person.Ref">
                  {{ person.Description }} · {{ senderPaymentLabel(person) }}
                </option>
              </select>
              <span
                v-if="selectedSender"
                class="mt-1 block text-xs"
                :class="
                  selectedSender.canPaymentControl === true
                    ? 'text-emerald-700'
                    : selectedSender.canPaymentControl === false
                      ? 'text-red-700'
                      : 'text-slate-700'
                "
                >{{ senderPaymentLabel(selectedSender) }}</span
              >
            </label>
            <label v-if="contacts.length > 1 || !draft.contact" class="text-sm"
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
              >Контроль оплаты, грн<input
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
        <div
          v-if="hasAttemptedCreate && validationErrors.length"
          class="rounded-lg bg-red-50 p-3 text-sm font-semibold text-red-700"
          role="alert"
        >
          <p>Для создания ТТН заполните или проверьте поля</p>
          <ul class="mt-1 list-disc pl-5">
            <li v-for="message in validationErrors" :key="message">{{ message }}</li>
          </ul>
        </div>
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
            :disabled="isBusy"
            class="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50"
          >
            {{ isBusy ? 'Подождите…' : 'Создать ТТН' }}
          </button>
        </div>
      </form>
    </div>
  </Teleport>
</template>
