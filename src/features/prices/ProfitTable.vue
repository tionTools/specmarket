<script setup lang="ts">
import { computed, ref, onMounted, reactive } from 'vue'
import { FlexRender, useTable, tableFeatures, type ColumnDef } from '@tanstack/vue-table'
import { quote } from './profit'
import type { PriceItem } from './priceCatalog'
import { latestRates, saveSettings, type PriceSettings, type RateSource } from './profitData'
const props = defineProps<{
  items: PriceItem[]
  rate: number
  previous: number
  config: PriceSettings
  guest: boolean
}>()
const emit = defineEmits<{ updated: [values: PriceSettings] }>()
const platform = ref<'prom' | 'epic'>('prom'),
  search = ref(''),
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
onMounted(load)
type Draft = { price: number | string; usd: boolean; pct: number | string; ship: number | string }
const drafts = reactive<Record<string, Draft>>({})
function initial(key: string): Draft {
  const raw = props.config[key + '.price'],
    usd = platform.value === 'prom' && props.config[key + '.usd'] === 1
  return {
    price: raw ?? '',
    usd,
    pct: (props.config[key + '.pct'] ?? -1) < 0 ? '' : props.config[key + '.pct']!,
    ship: (props.config[key + '.ship'] ?? -1) < 0 ? '' : props.config[key + '.ship']!,
  }
}
function fmt(n: number) {
  return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
function calculate(item: PriceItem) {
  const key = platform.value + '.' + item.remoteId,
    base = initial(key),
    d = drafts[key] ?? base,
    source = sources.value[key]
  const [min = 0, shipping = 0, fee = 0, target = 0] = params.value
  function run(v: Draft, rate: number) {
    const pct = v.pct === '' ? source?.pct : Number(v.pct),
      ship = platform.value === 'prom' ? null : v.ship === '' ? shipping : Number(v.ship)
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
    return quote(Number(v.price), v.usd ? rate : 1, cost, min, fee + pct, ship, target)
  }
  const a = run(d, props.rate),
    first = d.price === '' ? run({ ...d, price: 0.01 }, props.rate) : null,
    saved = run(base, props.rate),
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
function input(e: Event) {
  const el = e.target as HTMLInputElement
  return el.value === '' ? '' : Number(el.value.replace(',', '.'))
}
function convert(r: Row) {
  const usd = !r.d.usd
  change(r, {
    usd,
    price: r.d.price === '' ? '' : +(+r.d.price * (usd ? 1 / props.rate : props.rate)).toFixed(2),
  })
}
const all = computed(() =>
  props.items.filter((i) => i.kind !== 'group' && i.remoteId).map(calculate),
)
const data = computed(() =>
  all.value.filter(
    (r) =>
      (!only.value || r.below || r.changed) &&
      r.item.name.toLowerCase().includes(search.value.trim().toLowerCase()),
  ),
)
const features = tableFeatures({})
const columns: ColumnDef<typeof features, Row>[] = [
  'Товар',
  'Вход',
  'Цена',
  'Роялти, %',
  'Доставка, ₴',
  'Мин. шт. / чек',
  'Прибыль, ₴',
  'Было → стало',
  'Цена для цели',
  '',
].map((header, i) => ({ header, id: String(i), cell: () => '' }))
const table = useTable({ features, columns, data, getRowId: (r: Row) => r.key })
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
function apply(r: Row) {
  if (!r.a || !r.changed || dirty.value) return
  const d = r.d,
    p = Number(d.price),
    uah = d.usd ? Math.round(p * props.rate * 100 + 1e-8) / 100 : p
  if (!window.confirm('Сохранить в прайсе CRM «' + r.item.name + '» за ' + fmt(uah) + ' ₴?')) return
  const values: PriceSettings = {}
  for (const field of ['pct', 'ship'] as const)
    values[r.key + '.' + field] = d[field] === '' ? -1 : Number(d[field])
  values[r.key + '.price'] = p
  values[r.key + '.usd'] = Number(d.usd)
  if (props.config[r.key + '.baseline'] == null) values[r.key + '.baseline'] = r.old ?? r.a.margin
  void store(values, async () => {
    delete drafts[r.key]
  })
}
</script>
<template>
  <div class="profit">
    <div class="controls">
      <button
        v-for="k in ['prom', 'epic'] as const"
        :key="k"
        :class="{ active: platform === k }"
        @click="platform = k"
      >
        {{ k === 'prom' ? 'Пром' : 'Эпицентр' }}
      </button>
      <input v-model="search" placeholder="Поиск товара" class="search" />
      <label
        ><input type="checkbox" v-model="only" /> Ниже цели ({{
          all.filter((r) => r.below).length
        }})</label
      >
      <button @click="load" :disabled="loading">
        {{ loading ? 'Загрузка…' : 'Обновить роялти' }}
      </button>
    </div>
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
      Курс {{ fmt(rate) }} ₴/$ · «Было» — сохранённая рентабельность или расчёт по предыдущему
      курсу. При подборе цены показано сравнение с текущим прайсом.
    </p>
    <p>
      Расчёт для одного вида товара. На Проме доставка зависит от чека. Очистите ручное роялти для
      возврата к автоматическому. Цены на площадках не меняются.
    </p>
    <p role="status" v-if="error || msg || dirty" class="font-bold">
      {{
        error ||
        msg ||
        (valid ? 'Сохраните настройки перед применением цен.' : 'Проверьте значения настроек.')
      }}
    </p>
    <div class="overflow-auto max-h-[68vh]">
      <table>
        <thead>
          <tr v-for="g in table.getHeaderGroups()" :key="g.id">
            <th v-for="h in g.headers" :key="h.id"><FlexRender :header="h" /></th>
          </tr>
        </thead>
        <tbody>
          <template v-for="{ original: r } in table.getRowModel().rows" :key="r.key">
            <tr :class="{ changed: r.changed }">
              <td>{{ r.item.name }}</td>
              <td>
                <b v-if="r.item.usd != null">{{ r.item.usd }} $<br /></b
                >{{
                  r.item.usd != null
                    ? fmt(r.item.usd * rate)
                    : r.item.costUah != null
                      ? fmt(r.item.costUah)
                      : '—'
                }}
                ₴
              </td>
              <td>
                <input
                  aria-label="Цена"
                  :disabled="busy || guest"
                  type="number"
                  step="0.01"
                  :value="r.d.price"
                  @input="change(r, { price: input($event) })"
                />
                <button
                  v-if="platform === 'prom'"
                  :disabled="busy || guest || !rate"
                  @click="convert(r)"
                  title="Переключить валюту"
                >
                  {{ r.d.usd ? '$' : '₴' }}</button
                ><span v-else> ₴</span><small v-if="r.d.usd">{{ fmt(+r.d.price * rate) }} ₴</small>
              </td>
              <td
                :title="
                  r.source
                    ? '№ ' + r.source.number + ' · ' + r.source.date
                    : 'Нет привязанного заказа'
                "
              >
                <input
                  type="number"
                  step="any"
                  aria-label="Роялти"
                  :disabled="busy || guest"
                  :value="r.d.pct"
                  :placeholder="String(r.source?.pct ?? 'Укажите')"
                  @input="change(r, { pct: input($event) })"
                /><small>{{ r.d.pct !== '' ? 'Вручную' : r.source ? 'Авто' : 'Нет данных' }}</small>
              </td>
              <td v-if="platform === 'prom'">{{ r.a?.shipping ?? '—' }}</td>
              <td v-else>
                <input
                  type="number"
                  step="any"
                  aria-label="Доставка"
                  :disabled="busy || guest"
                  :value="r.d.ship"
                  :placeholder="String(params[1])"
                  @input="change(r, { ship: input($event) })"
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
                    @click="change(r, { price: r.a.suggested })"
                  >
                    {{ fmt(r.a.suggested) }} {{ r.d.usd ? '$' : '₴' }}</button
                  ><span v-else>{{ r.below ? 'Недостижима' : 'В норме' }}</span
                  ><small v-if="r.a.suggested"
                    >{{ r.a.next }} шт.
                    {{ r.d.usd ? '· ' + fmt(r.a.suggested * rate) + ' ₴' : '' }}</small
                  >
                </td></template
              >
              <td v-else colspan="4">
                <button
                  v-if="r.initialPrice"
                  :disabled="guest || busy"
                  @click="change(r, { price: r.initialPrice })"
                >
                  Подставить для цели · {{ fmt(r.initialPrice) }} {{ r.d.usd ? '$' : '₴' }}
                </button>
                <span v-else>Проверьте вход, цену и роялти</span>
              </td>
              <td>
                <template v-if="r.changed"
                  ><button
                    class="active"
                    :disabled="guest || busy || dirty || !r.a || loading"
                    @click="apply(r)"
                  >
                    Применить</button
                  ><button :disabled="busy" @click="delete drafts[r.key]" title="Сбросить">
                    ↶
                  </button></template
                >
              </td>
            </tr></template
          >
        </tbody>
      </table>
    </div>
  </div>
</template>
<style scoped>
.profit {
  padding: 12px;
  font-size: 13px;
  color: var(--text);
}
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
input::-webkit-inner-spin-button {
  display: none;
}
.search {
  width: 180px;
}
table {
  width: 100%;
  text-align: right;
}
th,
td {
  padding: 8px 5px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
th:first-child,
td:first-child {
  text-align: left;
  white-space: normal;
  min-width: 145px;
}
thead {
  position: sticky;
  top: 0;
  background: var(--surface-raised);
  z-index: 1;
}
.changed {
  box-shadow: inset 3px 0 #2563eb;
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
</style>
