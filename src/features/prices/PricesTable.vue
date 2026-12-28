<script setup lang="ts">
import { quote } from './profit'
import { latestRates, saveSettings, type PriceSettings, type RateSource } from './profitData'
import { reactive, computed, h, nextTick, onMounted, ref, watch } from 'vue'
import { GripVertical, Link2, Plus, Search, Trash2, X } from '@lucide/vue'
import {
  FlexRender,
  columnVisibilityFeature,
  columnFilteringFeature,
  createFilteredRowModel,
  globalFilteringFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
} from '@tanstack/vue-table'

import type { PriceItem } from './priceCatalog'
import type { MarketplaceEnabled, MarketplacePlatform } from '@/features/marketplaces/syncSettings'
import PlatformLogo from '@/components/ui/PlatformLogo.vue'

type PriceField = 'usd' | 'costUah' | 'prom' | 'epic' | 'kastaOne' | 'kastaTwo' | 'kastaThree'

const props = defineProps<{
  config: PriceSettings
  previous: number
  showPricing: boolean
  items: PriceItem[]
  marketplaceEnabled: MarketplaceEnabled
  usdRate: number
  editingCell: string | null
  guest: boolean
  linkMode?: boolean
  selectMode?: boolean
  linkedPriceItemId?: string | null
  initialSearch?: string
}>()

const emit = defineEmits<{
  updated: [values: PriceSettings]
  startDragging: [id: number]
  moveItem: [id: number]
  insertItemAfter: [id: number]
  confirmDelete: [item: PriceItem]
  toggleNameEdit: [item: PriceItem, event: KeyboardEvent]
  togglePriceEdit: [item: PriceItem, field: PriceField, event: KeyboardEvent]
  finishEdit: [item: PriceItem, field: 'name' | PriceField, event: Event]
  linkItem: [item: PriceItem]
}>()

const features = tableFeatures({
  columnFilteringFeature,
  globalFilteringFeature,
  filteredRowModel: createFilteredRowModel(),
  columnVisibilityFeature,
})

function selectNameWord(event: MouseEvent) {
  const field = event.currentTarget
  if (
    !(field instanceof HTMLInputElement) ||
    field.selectionStart === null ||
    field.selectionEnd === null
  )
    return
  const start = field.selectionStart
  const selected = field.value.slice(start, field.selectionEnd)
  const word = selected.trim()
  if (!word || word === selected || /\s/.test(word)) return
  const offset = start + selected.indexOf(word)
  field.setSelectionRange(offset, offset + word.length)
}

function formatPrice(value: number | null) {
  if (value === null) return ''
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace('.', ',')
}

function getCostUah(item: PriceItem) {
  return item.usd === null ? item.costUah : item.usd * props.usdRate
}

function getCellKey(item: PriceItem, field: string) {
  return `${item.id}-${field}`
}

function priceCell(
  field: PriceField,
  className: string | ((item: PriceItem) => string),
  value: (item: PriceItem) => number | null,
) {
  return ({ row }: { row: { original: PriceItem } }) => {
    const item = row.original
    const disabled = field === 'costUah' && item.usd !== null
    return h('input', {
      value: formatPrice(value(item)),
      class: `catalog-cell-edit ${typeof className === 'function' ? className(item) : className}`,
      inputmode: 'decimal',
      type: 'text',
      readonly: disabled || props.editingCell !== getCellKey(item, field),
      onBlur: (event: Event) => emit('finishEdit', item, field, event),
      onKeydown: (event: KeyboardEvent) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          emit('togglePriceEdit', item, field, event)
        }
      },
    })
  }
}

const allColumns = [
  {
    accessorKey: 'name',
    header: 'Название',
    cell: ({ row }: { row: { original: PriceItem } }) => {
      const item = row.original
      const editing = props.editingCell === getCellKey(item, 'name')
      return h(
        'div',
        {
          class: props.showPricing
            ? 'flex min-w-0 w-full items-center gap-1.5'
            : 'flex w-[32rem] items-center gap-1.5',
        },
        [
          h(
            'span',
            { draggable: true, class: 'cursor-grab shrink-0', 'aria-label': 'Перетащить' },
            [h(GripVertical, { class: 'text-slate-400' })],
          ),
          h('input', {
            value: item.name,
            title: item.name,
            'data-copy-name': '',
            onDblclick: selectNameWord,
            onDragstart: (event: DragEvent) => event.stopPropagation(),
            readonly: !editing,
            class: `catalog-cell-edit w-full cursor-text rounded-lg border px-2 py-1 font-semibold transition caret-slate-900 selection:bg-blue-200 selection:text-slate-950 focus:outline-none ${
              editing
                ? 'border-blue-400 bg-white'
                : 'border-slate-200 bg-white hover:border-blue-300 focus:border-blue-400 focus:ring-2 focus:ring-blue-200'
            }`,
            onBlur: (event: Event) => emit('finishEdit', item, 'name', event),
            onKeydown: (event: KeyboardEvent) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                emit('toggleNameEdit', item, event)
              }
            },
          }),
        ],
      )
    },
  },
  {
    accessorKey: 'usd',
    header: () =>
      h('span', { class: 'rounded-full bg-emerald-100 px-1 py-0.5 text-emerald-800' }, 'Вход, $'),
    cell: priceCell(
      'usd',
      'w-[3.75rem] rounded-lg border border-emerald-200 bg-emerald-50 px-1.5 py-1',
      (item) => item.usd,
    ),
  },
  {
    id: 'costUah',
    header: () =>
      h('span', { class: 'rounded-full bg-[#f7e2df] px-1 py-0.5 text-[#8d4d58]' }, 'Вход, ₴'),
    cell: priceCell(
      'costUah',
      'w-[4.5rem] rounded-lg border border-[#edcac6] bg-[#fff5f3] px-1.5 py-1',
      getCostUah,
    ),
  },
  {
    accessorKey: 'prom',
    header: () => h(PlatformLogo, { platform: 'Пром' }),
    cell: priceCell(
      'prom',
      'w-[4.5rem] rounded-lg border border-blue-100 px-1.5 py-1',
      (item) => item.prom,
    ),
  },
  {
    accessorKey: 'epic',
    header: () => h(PlatformLogo, { platform: 'Эпицентр' }),
    cell: priceCell(
      'epic',
      'w-[4.5rem] rounded-lg border border-emerald-100 px-1.5 py-1',
      (item) => item.epic,
    ),
  },
  {
    accessorKey: 'kastaOne',
    header: () => h('span', 'Каста обычная'),
    cell: priceCell(
      'kastaOne',
      'w-[4.5rem] rounded-lg border border-orange-100 px-1.5 py-1',
      (item) => item.kastaOne,
    ),
  },
  {
    accessorKey: 'kastaTwo',
    header: () => h('span', 'Каста Рек'),
    cell: priceCell(
      'kastaTwo',
      'w-[4.5rem] rounded-lg border border-orange-100 px-1.5 py-1',
      (item) => item.kastaTwo,
    ),
  },
  {
    accessorKey: 'kastaThree',
    header: () => h('span', 'Каста акция'),
    cell: priceCell(
      'kastaThree',
      'w-[4.5rem] rounded-lg border border-orange-100 px-1.5 py-1',
      (item) => item.kastaThree,
    ),
  },
  {
    id: 'actions',
    header: () => h('span', { class: 'sr-only' }, 'Действия'),
    cell: ({ row }: { row: { original: PriceItem } }) => {
      const linked = props.linkMode && row.original.remoteId === props.linkedPriceItemId
      return props.linkMode || props.selectMode
        ? h(
            'button',
            {
              class: `inline-flex items-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs font-semibold disabled:opacity-40 ${
                linked
                  ? 'border-emerald-500 bg-emerald-100 text-emerald-900 ring-1 ring-emerald-300'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
              }`,
              disabled:
                !row.original.remoteId || (props.selectMode && row.original.kind === 'group'),
              title: props.selectMode
                ? 'Выбрать эту позицию'
                : linked
                  ? 'Обновить себестоимость этой позиции (ручная себестоимость сохранится)'
                  : 'Привязать эту позицию',
              type: 'button',
              onClick: () => emit('linkItem', row.original),
            },
            [
              h(Link2, { class: 'size-4', 'aria-hidden': 'true' }),
              h('span', props.selectMode ? 'Выбрать' : linked ? 'Обновить' : 'Привязать'),
            ],
          )
        : h(
            'button',
            {
              class: 'rounded-lg p-2 text-rose-700 hover:bg-rose-50',
              title: 'Удалить позицию',
              type: 'button',
              onClick: () => emit('confirmDelete', row.original),
            },
            [
              h(Trash2, { class: 'size-4', 'aria-hidden': 'true' }),
              h('span', { class: 'sr-only' }, 'Удалить позицию'),
            ],
          )
    },
  },
] satisfies ColumnDef<typeof features, PriceItem>[]

const columnPlatforms: Record<string, MarketplacePlatform> = {
  prom: 'Пром',
  epic: 'Эпицентр',
  kastaOne: 'Каста',
  kastaTwo: 'Каста',
  kastaThree: 'Каста',
}
const columns = computed(() =>
  allColumns.filter((column) => {
    const columnId = 'accessorKey' in column ? column.accessorKey : column.id
    if (props.showPricing && String(columnId).startsWith('kasta')) return false
    if (columnId === 'prom' || columnId === 'epic') return false
    const platform = columnPlatforms[String(columnId)]
    return !platform || props.marketplaceEnabled[platform]
  }),
)

const platform = ref<'prom' | 'epic'>('prom'),
  only = ref(false),
  busy = ref(false),
  msg = ref(''),
  loading = ref(true),
  error = ref('')
const sources = ref<Record<string, RateSource>>({})
const fields = ['Минимальный заказ, ₴', 'Доставка, ₴', 'Эквайринг, %', 'Цель, %']
const defaults = { prom: [100, 10, 1.7, 10], epic: [200, 35, 0, 10] }
function parameters(k: 'prom' | 'epic') {
  return defaults[k].map((v, i) => props.config[k + '.p' + i] ?? v)
}
const prefs = reactive({ prom: parameters('prom'), epic: parameters('epic') })
const params = computed(() => prefs[platform.value])
const valid = computed(() =>
  params.value.every((x, i) => Number.isFinite(x) && x >= 0 && (i < 2 || x < 100)),
)
async function load() {
  loading.value = true
  error.value = ''
  try {
    sources.value = await latestRates()
  } catch {
    error.value = 'Не удалось получить роялти из заказов.'
  } finally {
    loading.value = false
  }
}
onMounted(() =>
  watch(
    () => props.showPricing,
    (enabled) => {
      if (!enabled) return
      prefs.prom = parameters('prom')
      prefs.epic = parameters('epic')
      void load()
    },
    { immediate: true },
  ),
)
type Draft = { price: number | string; usd: boolean; pct: number | string; ship: number | string }
const drafts = reactive<Record<string, Draft>>({})
function initial(key: string, item: PriceItem): Draft {
  const raw = props.config[key + '.price'],
    storedUsd = platform.value === 'prom' && props.config[key + '.usd'] === 1,
    usd = storedUsd && item.usd !== null
  return {
    price: raw == null ? '' : storedUsd && !usd ? +(raw * props.usdRate).toFixed(2) : raw,
    usd,
    pct: (props.config[key + '.pct'] ?? -1) < 0 ? '' : +props.config[key + '.pct']!.toFixed(2),
    ship: (props.config[key + '.ship'] ?? -1) < 0 ? '' : props.config[key + '.ship']!,
  }
}
function fmt(n: number) {
  return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
function calculate(item: PriceItem) {
  const key = platform.value + '.' + item.remoteId,
    base = initial(key, item),
    d = drafts[key] ?? base,
    source = sources.value[key]
  const [min = 0, shipping = 0, fee = 0, target = 0] = params.value
  function run(v: Draft, rate: number) {
    const pct = v.pct === '' ? source?.pct : Number(String(v.pct).replace(',', '.')),
      ship =
        v.ship === ''
          ? platform.value === 'prom'
            ? null
            : shipping
          : Number(String(v.ship).replace(',', '.'))
    const cost = item.usd === null ? item.costUah : item.usd * rate
    if (
      !valid.value ||
      pct == null ||
      pct < 0 ||
      pct >= 100 ||
      cost == null ||
      ((v.usd || item.usd !== null) && !rate)
    )
      return null
    return quote(
      Number(String(v.price).replace(',', '.')),
      v.usd ? rate : 1,
      cost,
      min,
      fee + pct,
      ship,
      target,
    )
  }
  const a = run(d, props.usdRate),
    first = d.price === '' ? run({ ...d, price: 0.01 }, props.usdRate) : null,
    saved = run(base, props.usdRate),
    before = props.config[key + '.baseline'] ?? run(base, props.previous)?.margin
  const changed = JSON.stringify(d) !== JSON.stringify(base)
  return {
    item,
    key,
    d,
    source,
    initialPrice: first ? (first.suggested ?? (first.margin >= target ? 0.01 : null)) : null,
    a,
    changed,
    old: changed ? saved?.margin : before,
    below: !!a && a.margin + 1e-8 < target,
  }
}
type Row = ReturnType<typeof calculate>
function change(r: Row, patch: Partial<Draft>) {
  drafts[r.key] = { ...r.d, ...patch }
  msg.value = ''
}
function decimal(e: Event) {
  return (e.target as HTMLInputElement).value
}
function roundRoyalty(r: Row, event: Event) {
  const value = decimal(event)
  if (value === '') return
  const number = Number(value.replace(',', '.'))
  if (!Number.isFinite(number)) return
  const rounded = +number.toFixed(2)
  const field = event.target as HTMLInputElement
  field.value = String(rounded).replace('.', ',')
  change(r, { pct: rounded })
}
function convertedPrice(r: Row, usd: boolean) {
  if (r.d.price === '' || !props.usdRate) return ''
  const value = Number(String(r.d.price).replace(',', '.'))
  return Number.isFinite(value)
    ? +(value * (r.d.usd === usd ? 1 : usd ? 1 / props.usdRate : props.usdRate)).toFixed(2)
    : ''
}
function changePrice(r: Row, event: Event, usd: boolean) {
  change(r, { price: decimal(event), usd })
}
const all = computed(() =>
  props.items.filter((i) => i.kind !== 'group' && i.remoteId).map(calculate),
)

const byId = computed(() => new Map(all.value.map((r) => [r.item.remoteId, r])))
const profitHeaders = [
  'Цена $ / ₴',
  'Роялти, %',
  'Дост. ₴',
  'Шт. / чек',
  'Прибыль / шт. ₴',
  'Рентаб. было → стало',
  'Для цели',
]
async function store(values: PriceSettings, done?: () => Promise<void>) {
  if (busy.value || props.guest) return
  busy.value = true
  msg.value = ''
  try {
    await saveSettings(values)
    emit('updated', values)
    await done?.()
    msg.value = 'Сохранено в CRM'
  } catch (e) {
    msg.value = 'Проверьте сохранение. ' + String(e)
  } finally {
    busy.value = false
  }
}
function saveParams() {
  void store(Object.fromEntries(params.value.map((v, i) => [platform.value + '.p' + i, v])))
}
const dirty = computed(() => params.value.some((v, i) => v !== parameters(platform.value)[i]))
function snapshot() {
  const values: PriceSettings = {}
  for (const r of all.value)
    if (r.a && !r.changed) values[r.key + '.baseline'] = +r.a.margin.toFixed(6)
  if (Object.keys(values).length) void store(values)
}
let pendingEdits = Promise.resolve()
function saveEdit(values: PriceSettings) {
  pendingEdits = pendingEdits.then(async () => {
    try {
      await saveSettings(values)
      emit('updated', values)
      msg.value = 'Сохранено в CRM'
    } catch (error) {
      msg.value = 'Не удалось сохранить. ' + String(error)
    }
  })
}
function savePriceOnBlur(r: Row) {
  if (props.guest) return
  const current = calculate(r.item)
  const price = Number(String(current.d.price).replace(',', '.'))
  if (!current.changed || current.d.price === '' || !Number.isFinite(price) || price <= 0) return
  saveEdit({ [current.key + '.price']: price, [current.key + '.usd']: Number(current.d.usd) })
}
function useSuggestedPrice(r: Row, price: number) {
  change(r, { price })
  saveEdit({ [r.key + '.price']: price, [r.key + '.usd']: Number(r.d.usd) })
}
function saveExtraOnBlur(r: Row, field: 'pct' | 'ship') {
  if (props.guest) return
  const current = calculate(r.item)
  const raw = current.d[field]
  const value = raw === '' ? -1 : Number(String(raw).replace(',', '.'))
  if (!Number.isFinite(value) || value < -1 || (field === 'pct' && value >= 100)) return
  const rounded = +value.toFixed(2)
  const key = current.key + '.' + field
  if ((props.config[key] ?? -1) === rounded) return
  const draft = drafts[current.key]
  if (draft) drafts[current.key] = { ...draft, [field]: rounded < 0 ? '' : rounded }
  saveEdit({ [key]: rounded })
}

const data = computed(() =>
  props.showPricing && only.value
    ? props.items.filter((item) => {
        const r = byId.value.get(item.remoteId)
        return r?.below || r?.changed
      })
    : props.items,
)
const table = useTable({
  features,
  columns,
  data,
  getRowId: (item: PriceItem) => String(item.id),
  globalFilterFn: (row, _columnId, filterValue) => {
    const search = String(filterValue ?? '')
      .trim()
      .toLowerCase()
    return !search || row.original.name.toLowerCase().includes(search)
  },
})
const isEmpty = computed(() => table.getRowModel().rows.length === 0)

const searchInput = ref<HTMLInputElement | null>(null)

function handleSearch(event: Event) {
  table.setGlobalFilter((event.target as HTMLInputElement).value)
}

function focusSearch() {
  void nextTick(() => {
    searchInput.value?.focus()
    searchInput.value?.select()
  })
}

onMounted(() => {
  table.setGlobalFilter(props.initialSearch ?? '')
  focusSearch()
})

watch(
  () => props.initialSearch,
  (value) => {
    if (value === undefined) return
    table.setGlobalFilter(value)
    focusSearch()
  },
)

defineExpose({ focusSearch })
</script>

<template>
  <div class="flex flex-wrap items-center gap-3 border-b border-slate-200 p-4">
    <div class="relative w-full max-w-md">
      <Search
        class="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-slate-500"
        aria-hidden="true"
      />
      <input
        ref="searchInput"
        :value="table.atoms.globalFilter.get()"
        class="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-10 pr-10 text-sm outline-none transition focus:border-emerald-600"
        placeholder="Поиск по названию товара"
        @input="handleSearch"
      />
      <button
        v-if="table.atoms.globalFilter.get()"
        class="absolute right-2 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-slate-400 hover:bg-slate-200 hover:text-slate-700"
        type="button"
        aria-label="Очистить поиск"
        @click="(table.setGlobalFilter(''), focusSearch())"
      >
        <X class="size-4" aria-hidden="true" />
      </button>
    </div>
    <div class="controls" v-if="showPricing">
      <button
        v-for="k in ['prom', 'epic'] as const"
        :key="k"
        :class="{ active: platform === k }"
        @click="platform = k"
      >
        {{ k === 'prom' ? 'Пром' : 'Эпицентр' }}
      </button>
      <label
        ><input type="checkbox" v-model="only" /> Ниже цели ({{
          all.filter((r) => r.below).length
        }})</label
      >
      <button @click="load" :disabled="loading">
        {{ loading ? 'Загрузка…' : 'Обновить роялти' }}
      </button>
    </div>
  </div>
  <div class="profit" v-if="showPricing">
    <details>
      <summary class="cursor-pointer my-2">
        Настройки расчёта · Минимальный заказ, ₴ {{ params[0] }} · Цель {{ params[3] }}%
      </summary>
      <fieldset :disabled="guest || busy" class="controls params">
        <label v-for="(f, i) in fields" :key="f" v-show="i !== 1 || platform !== 'prom'"
          >{{ f }}<input type="number" min="0" step="any" v-model.number="params[i]"
        /></label>
        <b v-if="platform === 'prom'">До 700 ₴ — 10 ₴ · от 700 ₴ — 30 ₴</b
        ><button :disabled="!valid || !dirty" @click="saveParams">Сохранить настройки</button>
        <button
          :disabled="dirty || loading || !!error || all.some((r) => r.changed)"
          @click="snapshot"
        >
          Запомнить для сравнения
        </button>
      </fieldset>
      <p>
        Курс {{ fmt(usdRate) }} ₴/$ · «Было» — сохранённая рентабельность или расчёт по предыдущему
        курсу. При подборе цены показано сравнение с текущим прайсом.
      </p>
      <p>
        Расчёт для одного вида товара. На Проме доставка зависит от чека. Очистите ручное роялти для
        возврата к автоматическому. Цены на площадках не меняются.
      </p>
    </details>
    <p role="status" v-if="error || msg || dirty" class="font-bold">
      {{
        error ||
        msg ||
        (valid ? 'Сохраните настройки перед применением цен.' : 'Проверьте значения настроек.')
      }}
    </p>
  </div>
  <div class="overflow-visible" :class="{ integrated: showPricing }">
    <table
      class="catalog-table w-full border-collapse text-left text-sm"
      :class="{ 'pointer-events-none select-none opacity-75': guest }"
    >
      <thead
        class="sticky top-0 z-20 bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-500 shadow-sm"
      >
        <tr v-for="headerGroup in table.getHeaderGroups()" :key="headerGroup.id">
          <th
            v-for="header in headerGroup.headers"
            :key="header.id"
            class="px-1 py-3"
            :class="{
              'sticky left-0 z-30 bg-slate-50 px-3 py-2': header.column.id === 'name',
              'text-blue-700': header.column.id === 'prom',
              'text-emerald-700': header.column.id === 'epic',
              'w-[4.5rem] text-center text-orange-600': header.column.id.startsWith('kasta'),
              'w-28': header.column.id === 'actions' && (linkMode || selectMode),
              'w-10': header.column.id === 'actions' && !(linkMode || selectMode),
            }"
          >
            <FlexRender v-if="!header.isPlaceholder" :header="header" />
          </th>
          <template v-if="showPricing"
            ><th v-for="(title, i) in profitHeaders" :key="i" class="text-right px-1">
              <template v-if="i === 0"
                >Цена <span v-if="platform === 'prom'" class="currency usd">$</span>
                <span class="currency uah">₴</span></template
              >
              <template v-else>{{ title }}</template>
            </th></template
          >
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="row in table.getRowModel().rows"
          :key="row.id"
          class="group border-t border-slate-100 hover:bg-slate-50"
          :class="{
            'bg-emerald-50 ring-1 ring-inset ring-emerald-300':
              linkMode && row.original.remoteId === linkedPriceItemId,
          }"
          @dragover.prevent
          @dragstart="emit('startDragging', row.original.id)"
          @drop="emit('moveItem', row.original.id)"
        >
          <td
            v-if="row.original.kind === 'group'"
            :colspan="
              table.getVisibleLeafColumns().length + (showPricing ? profitHeaders.length : 0)
            "
            class="relative border-y-2 border-emerald-200 bg-emerald-50 px-3 py-2"
          >
            <div class="flex items-center gap-3">
              <span draggable="true" class="cursor-grab" aria-label="Перетащить"
                ><GripVertical class="text-emerald-700"
              /></span>
              <input
                :value="row.original.name"
                data-copy-name
                @dblclick="selectNameWord"
                @dragstart.stop
                :readonly="editingCell !== getCellKey(row.original, 'name')"
                class="catalog-cell-edit w-full max-w-md rounded-lg border border-emerald-200 bg-white px-2 py-1 font-bold uppercase text-emerald-950"
                @blur="emit('finishEdit', row.original, 'name', $event)"
                @keydown.enter.prevent="emit('toggleNameEdit', row.original, $event)"
              />
              <button
                class="ml-auto shrink-0 rounded-lg p-2 text-rose-700 hover:bg-rose-50"
                title="Удалить группу"
                type="button"
                @click="emit('confirmDelete', row.original)"
              >
                <Trash2 class="size-4" aria-hidden="true" /><span class="sr-only"
                  >Удалить группу</span
                >
              </button>
            </div>
            <button
              v-if="!guest"
              class="absolute -bottom-2 -right-2 z-40 grid size-5 place-items-center rounded-full border border-emerald-300 bg-white text-emerald-700 opacity-0 shadow-sm transition hover:bg-emerald-50 focus:opacity-100 group-hover:opacity-100"
              title="Добавить позицию ниже"
              type="button"
              @mousedown.stop
              @click.stop="emit('insertItemAfter', row.original.id)"
            >
              <Plus class="size-3" aria-hidden="true" />
              <span class="sr-only">Добавить позицию ниже</span>
            </button>
          </td>
          <template v-else>
            <td
              v-for="cell in row.getAllCells()"
              :key="cell.id"
              class="px-2 py-1.5"
              :class="{
                'sticky left-0 bg-white px-3 group-hover:bg-slate-50': cell.column.id === 'name',
                relative: cell.column.id === 'actions',
              }"
            >
              <FlexRender :cell="cell" />
              <button
                v-if="cell.column.id === 'actions' && !guest"
                class="absolute -bottom-2 -right-2 z-40 grid size-5 place-items-center rounded-full border border-emerald-300 bg-white text-emerald-700 opacity-0 shadow-sm transition hover:bg-emerald-50 focus:opacity-100 group-hover:opacity-100"
                title="Добавить позицию ниже"
                type="button"
                @mousedown.stop
                @click.stop="emit('insertItemAfter', row.original.id)"
              >
                <Plus class="size-3" aria-hidden="true" />
                <span class="sr-only">Добавить позицию ниже</span>
              </button>
            </td>
            <template v-if="showPricing">
              <template v-for="r in [byId.get(row.original.remoteId)]" :key="r?.key ?? row.id">
                <template v-if="r">
                  <td class="price-pair">
                    <template v-if="platform === 'prom' && r.item.usd !== null">
                      <label
                        ><span class="currency usd">$</span>
                        <input
                          aria-label="Цена в долларах"
                          type="text"
                          inputmode="decimal"
                          :disabled="busy || guest || !usdRate"
                          :value="r.d.usd ? r.d.price : convertedPrice(r, true)"
                          @input="changePrice(r, $event, true)"
                          @blur="savePriceOnBlur(r)"
                          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                      /></label>
                    </template>
                    <label
                      ><span class="currency uah">₴</span>
                      <input
                        aria-label="Цена в гривнах"
                        type="text"
                        inputmode="decimal"
                        :disabled="busy || guest"
                        :value="r.d.usd ? convertedPrice(r, false) : r.d.price"
                        @input="changePrice(r, $event, false)"
                        @blur="savePriceOnBlur(r)"
                        @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                    /></label>
                  </td>
                  <td
                    :title="
                      r.source
                        ? '№ ' + r.source.number + ' · ' + r.source.date
                        : 'Нет привязанного заказа'
                    "
                  >
                    <input
                      type="text"
                      inputmode="decimal"
                      aria-label="Роялти"
                      :disabled="busy || guest"
                      :value="r.d.pct"
                      :placeholder="String(r.source?.pct ?? 'Укажите')"
                      @input="change(r, { pct: decimal($event) })"
                      @blur="(roundRoyalty(r, $event), saveExtraOnBlur(r, 'pct'))"
                      @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                    />
                  </td>
                  <td>
                    <input
                      type="text"
                      inputmode="decimal"
                      aria-label="Доставка"
                      :disabled="busy || guest"
                      :value="r.d.ship"
                      :placeholder="
                        String(platform === 'prom' ? (r.a?.shipping ?? params[1]) : params[1])
                      "
                      title="Пустое поле использует доставку по умолчанию. Для отмены доставки введите 0."
                      @input="change(r, { ship: decimal($event) })"
                      @blur="saveExtraOnBlur(r, 'ship')"
                      @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                    />
                  </td>
                  <template v-if="r.a"
                    ><td>
                      {{ r.a.q }} шт.<small>{{ fmt(r.a.total) }} ₴</small>
                    </td>
                    <td>{{ fmt(r.a.profit) }}</td>
                    <td>
                      <small v-if="r.old != null">{{ fmt(r.old) }}% →</small
                      ><b :class="r.a.profit < 0 ? 'loss' : r.below ? 'low' : 'good'"
                        >{{ fmt(r.a.margin) }}%</b
                      >
                    </td>
                    <td>
                      <button
                        v-if="r.a.suggested"
                        :disabled="guest || busy"
                        @click="useSuggestedPrice(r, r.a.suggested)"
                      >
                        {{ fmt(r.a.suggested) }} {{ r.d.usd ? '$' : '₴' }}</button
                      ><span v-else>{{ r.below ? 'Недостижима' : 'В норме' }}</span
                      ><small v-if="r.a.suggested"
                        >{{ r.a.next }} шт.
                        {{ r.d.usd ? '· ' + fmt(r.a.suggested * usdRate) + ' ₴' : '' }}</small
                      >
                    </td></template
                  >
                  <td v-else colspan="4">
                    <button
                      v-if="r.initialPrice"
                      :disabled="guest || busy"
                      @click="useSuggestedPrice(r, r.initialPrice)"
                    >
                      Подставить для цели · {{ fmt(r.initialPrice) }} {{ r.d.usd ? '$' : '₴' }}
                    </button>
                    <span v-else>Проверьте вход, цену и роялти</span>
                  </td>
                </template>
                <td v-else :colspan="profitHeaders.length">Сохранение…</td>
              </template>
            </template>
          </template>
        </tr>
      </tbody>
    </table>
  </div>
  <p v-if="isEmpty" class="p-8 text-center text-sm text-slate-500">Товары не найдены.</p>
</template>

<style scoped>
.catalog-table input[data-copy-name] {
  pointer-events: auto;
  user-select: text;
  min-width: 0;
}
:global(#app input[data-copy-name][readonly]:focus::selection) {
  background: white;
  color: #153b7e;
}
.catalog-cell-edit[readonly]:focus {
  outline: none;
  box-shadow: 0 0 0 2px #60a5fa;
}

.catalog-cell-edit:not([readonly]) {
  outline: none;
  background-color: #fffbeb;
  box-shadow: 0 0 0 2px #fbbf24;
}
.integrated {
  width: 100%;
  overflow: visible;
}
.catalog-table thead th {
  position: sticky;
  top: 0;
  z-index: 20;
  background: #f1f5f9;
}
.catalog-table thead th:first-child {
  z-index: 30;
}
.integrated .catalog-table {
  width: 100%;
  table-layout: fixed;
}
.integrated th:first-child,
.integrated td:first-child {
  width: 21%;
}
.integrated th:nth-child(2),
.integrated td:nth-child(2) {
  width: 6%;
}
.integrated th:nth-child(3),
.integrated td:nth-child(3) {
  width: 7%;
}
.integrated th:nth-child(4),
.integrated td:nth-child(4) {
  width: 4%;
}
.integrated th:nth-child(5),
.integrated td:nth-child(5) {
  width: 14%;
}
.integrated th:nth-child(6),
.integrated td:nth-child(6) {
  width: 6%;
}
.integrated th:nth-child(7),
.integrated td:nth-child(7) {
  width: 5%;
}
.integrated th:nth-child(8),
.integrated td:nth-child(8) {
  width: 7%;
}
.integrated th:nth-child(9),
.integrated td:nth-child(9) {
  width: 7%;
}
.integrated th:nth-child(10),
.integrated td:nth-child(10) {
  width: 7%;
}
.integrated th:nth-child(11),
.integrated td:nth-child(11) {
  width: 9%;
}
.integrated td {
  overflow-wrap: anywhere;
}
.integrated td:nth-child(n + 5),
.integrated th:nth-child(n + 5) {
  padding: 2px 4px;
  white-space: normal;
  text-align: right;
}
.profit {
  padding: 8px 12px;
  font-size: 13px;
  color: var(--text);
}
.controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.controls button {
  border: 1px solid var(--border);
  padding: 6px 10px;
  border-radius: 7px;
  background: var(--surface);
  cursor: pointer;
  font-weight: 600;
}
.controls button.active {
  background: #1753ac;
  color: white;
}
.controls label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.currency {
  display: inline-block;
  padding: 0 4px;
  border-radius: 999px;
  font-weight: 700;
}
.currency.usd {
  background: var(--color-emerald-100, #d1fae5);
  color: var(--color-emerald-800, #065f46);
}
.currency.uah {
  background: #f7e2df;
  color: #8d4d58;
}
.integrated .price-pair label {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: 1px solid #cbd5e1;
  border-radius: 7px;
  padding: 3px 4px;
  background: white;
  width: calc(50% - 3px);
  margin: 0;
}
.integrated .price-pair input {
  min-width: 0;
  width: 100%;
  padding: 2px 0;
  border: 0;
  background: transparent;
  text-align: right;
}
.integrated .price-pair {
  white-space: nowrap;
}
.integrated td input[aria-label='Доставка'],
.integrated td input[aria-label='Роялти'] {
  box-sizing: border-box;
  max-width: 100%;
  min-width: 0;
  width: 100%;
  padding: 4px;
  text-align: right;
}
.profit,
.integrated td:nth-child(n + 5) {
  .controls {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .params {
    margin: 12px 0;
    background: var(--surface-raised);
    padding: 12px;
    border-radius: 10px;
    align-items: end;
  }
  .params input,
  small {
    display: block;
    margin-top: 3px;
  }
  button,
  input {
    border: 1px solid var(--border);
    padding: 6px;
    border-radius: 7px;
    background: var(--surface);
  }
  button {
    cursor: pointer;
    font-weight: 600;
  }
  button:hover {
    border-color: #2563eb;
  }
  button:disabled {
    opacity: 0.48;
    cursor: default;
  }
  .active {
    background: #1753ac;
    color: white;
  }
  input[type='number'] {
    width: 76px;
    text-align: right;
    appearance: textfield;
  }
  input[aria-label='Роялти'] {
    width: 68px;
    text-align: right;
  }
  .price-pair label {
    display: flex;
    align-items: center;
    gap: 3px;
    margin-right: 4px;
  }
  .price-pair input {
    width: min(100%, 7rem);
    text-align: right;
  }
  input::-webkit-inner-spin-button {
    display: none;
  }
  .loss,
  .low,
  .good {
    display: inline-block;
    padding: 4px;
    border-radius: 6px;
  }
  .loss {
    background: #fee2e2;
    color: #991b1b;
  }
  .low {
    background: #ffedd5;
    color: #9a3412;
  }
  .good {
    background: #dcfce7;
    color: #166534;
  }
  p {
    margin: 6px 0;
  }
  small {
    font-size: 12px;
  }
}
</style>
