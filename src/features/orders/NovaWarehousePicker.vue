<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { supabase } from '@/lib/supabase'

interface NovaEntry {
  Ref: string
  Description: string
  DescriptionRu?: string
  AreaDescription?: string
  SettlementTypeDescription?: string
  Number?: string | number
}
const props = defineProps<{
  orderId: string
  initialCity: string
  initialAddress?: string
  initialCityRef?: string
  initialWarehouseRef?: string
  label: string
}>()
const emit = defineEmits<{
  selected: [city: string, warehouse: string, cityName: string, warehouseNumber: string]
}>()
function normalizeCity(value: string) {
  const name = value
    .trim()
    .replace(/^(?:г|м|с)\.\s*/i, '')
    .toLowerCase()
  return name === 'харьков' ? 'харків' : name
}
const initialCity = props.initialCity.split(/\s+-\s+|[,:]/)[0]?.trim() ?? ''
const search = ref(normalizeCity(initialCity) === 'харків' ? 'Харків' : initialCity)
const initialAddress = props.initialAddress?.trim() ?? ''
const warehouseNumber =
  initialAddress.match(/^(?:№\s*)?(\d+)\s*(?:$|[,;])/)?.[1] ??
  initialAddress.match(/(?:відділення|отделение|поштомат|почтомат)\s*(?:№\s*)?(\d+)/i)?.[1] ??
  initialAddress.match(/№\s*(\d+)/)?.[1] ??
  ''
const warehouseSearch = ref(warehouseNumber)
const cities = ref<NovaEntry[]>([])
const warehouses = ref<NovaEntry[]>([])
const city = ref('')
const warehouse = ref('')
const isBusy = ref(false)
const errorMessage = ref('')
async function lookup(action: 'cities' | 'warehouses') {
  if (!supabase || isBusy.value) return
  isBusy.value = true
  errorMessage.value = ''
  warehouse.value = ''
  emit('selected', '', '', '', '')
  if (action === 'cities') {
    city.value = ''
    cities.value = []
  }
  warehouses.value = []
  try {
    const { data, error } = await supabase.functions.invoke('create-nova-waybill', {
      body: {
        orderId: props.orderId,
        action,
        search:
          action === 'cities' && normalizeCity(search.value) === 'харків'
            ? 'Харків'
            : action === 'cities'
              ? search.value
              : warehouseSearch.value,
        city: city.value,
      },
    })
    if (error || !data?.ok)
      throw new Error(data?.message ?? error?.message ?? 'Ошибка справочника.')
    if (action === 'cities') {
      cities.value = data.rows
      if (!cities.value.length) errorMessage.value = 'Город не найден.'
      const exact = cities.value.filter((item) =>
        [item.Description, item.DescriptionRu ?? ''].some(
          (name) => normalizeCity(name) === normalizeCity(search.value),
        ),
      )
      const remembered = cities.value.find((item) => item.Ref === props.initialCityRef)
      if (remembered) city.value = remembered.Ref
      else if (exact.length === 1 && exact[0]) city.value = exact[0].Ref
    } else {
      warehouses.value = data.rows
      if (!warehouses.value.length)
        errorMessage.value = 'Отделение не найдено. Уточните номер или название.'
      const exact = warehouses.value.filter(
        (item) => String(item.Number ?? '') === warehouseSearch.value.trim(),
      )
      const remembered = warehouses.value.find((item) => item.Ref === props.initialWarehouseRef)
      if (remembered || (exact.length === 1 && exact[0])) {
        warehouse.value = (remembered ?? exact[0])?.Ref ?? ''
        selectWarehouse()
      }
    }
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'Ошибка справочника.'
  } finally {
    isBusy.value = false
  }
  if (action === 'cities' && city.value) await lookup('warehouses')
}
onMounted(() => {
  if (search.value.length >= 2) void lookup('cities')
})
function selectWarehouse() {
  emit(
    'selected',
    city.value,
    warehouse.value,
    cities.value.find((item) => item.Ref === city.value)?.Description ?? '',
    String(warehouses.value.find((item) => item.Ref === warehouse.value)?.Number ?? ''),
  )
}
</script>

<template>
  <fieldset class="space-y-2 rounded-xl border border-slate-200 p-3">
    <legend class="px-1 font-semibold">{{ label }}</legend>
    <label class="block text-sm"
      >Город
      <div class="flex gap-2">
        <input
          v-model="search"
          class="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1"
          placeholder="Название города"
        />
        <button
          type="button"
          class="rounded-lg border border-blue-200 px-3 text-blue-700 disabled:opacity-50"
          :disabled="isBusy || search.trim().length < 2"
          @click="lookup('cities')"
        >
          Найти
        </button>
      </div>
    </label>
    <select
      v-if="cities.length"
      v-model="city"
      class="w-full rounded-lg border border-slate-300 p-2"
      :disabled="isBusy"
      @change="lookup('warehouses')"
    >
      <option value="" disabled>Выберите город</option>
      <option v-for="item in cities" :key="item.Ref" :value="item.Ref">
        {{ item.Description }} {{ item.SettlementTypeDescription }} {{ item.AreaDescription }}
      </option>
    </select>
    <template v-if="city">
      <label class="block text-sm"
        >Отделение / почтомат
        <div class="flex gap-2">
          <input
            v-model="warehouseSearch"
            class="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1"
            placeholder="Номер или название"
          />
          <button
            type="button"
            class="rounded-lg border border-blue-200 px-3 text-blue-700 disabled:opacity-50"
            :disabled="isBusy"
            @click="lookup('warehouses')"
          >
            Найти
          </button>
        </div>
      </label>
      <select
        v-if="warehouses.length"
        v-model="warehouse"
        class="w-full rounded-lg border border-slate-300 p-2"
        :disabled="isBusy"
        @change="selectWarehouse"
      >
        <option value="" disabled>Выберите отделение</option>
        <option v-for="item in warehouses" :key="item.Ref" :value="item.Ref">
          {{ item.Description }}
        </option>
      </select>
    </template>
    <p v-if="isBusy" class="text-sm">Загрузка…</p>
    <p v-if="errorMessage" class="text-sm text-red-700">{{ errorMessage }}</p>
  </fieldset>
</template>
