import { supabase } from '@/lib/supabase'
import { normalizeCurrencyDate } from './currencyRates'
export type PriceSettings = Record<string, number>
export type RateSource = { pct: number; date: string; number: string; stamp: string }
export async function settings() {
  const result: PriceSettings = {}
  if (!supabase) throw Error('Нет подключения')
  for (let start = 0; ; start += 500) {
    const { data, error } = await supabase
      .from('crm_settings')
      .select('key,numeric_value')
      .like('key', 'pricing.%')
      .order('key')
      .range(start, start + 499)
    if (error) throw Error(error.message)
    for (const r of data) result[r.key.slice(8)] = Number(r.numeric_value)
    if (data.length < 500) return result
  }
}
export async function saveSettings(values: PriceSettings) {
  if (!supabase) throw Error('Нет подключения')
  const { error } = await supabase.from('crm_settings').upsert(
    Object.entries(values).map(([key, numeric_value]) => ({
      key: 'pricing.' + key,
      numeric_value,
      updated_at: new Date().toISOString(),
    })),
    { onConflict: 'key' },
  )
  if (error) throw Error(error.message)
}
export async function latestRates() {
  if (!supabase) throw Error('Нет подключения')
  const result: Record<string, RateSource> = {}
  for (let start = 0; ; start += 500) {
    const { data, error } = await supabase
      .from('crm_order_items')
      .select(
        'id,price_item_id,royalty_percent,royalty_amount,quantity,price,crm_orders!inner(platform,order_date,order_time,order_number,status)',
      )
      .not('price_item_id', 'is', null)
      .in('crm_orders.platform', ['Пром', 'Эпицентр'])
      .order('id')
      .range(start, start + 499)
    if (error) throw Error(error.message)
    for (const row of data) {
      const o = Array.isArray(row.crm_orders) ? row.crm_orders[0] : row.crm_orders
      if (!o || /скас|отмен|cancel/i.test(o.status)) continue
      const date = normalizeCurrencyDate(o.order_date)
      const pct =
        row.royalty_percent ??
        (row.royalty_amount != null && row.price * row.quantity > 0
          ? (100 * row.royalty_amount) / (row.price * row.quantity)
          : null)
      if (!date || pct == null || !Number.isFinite(+pct) || pct < 0 || pct >= 100) continue
      const key = (o.platform === 'Пром' ? 'prom' : 'epic') + '.' + row.price_item_id
      const stamp =
        date + ' ' + (o.order_time || '00:00') + ' ' + String(o.order_number).padStart(14, '0')
      if (!result[key] || result[key].stamp < stamp)
        result[key] = { pct: +(+pct).toFixed(2), number: o.order_number, date: o.order_date, stamp }
    }
    if (data.length < 500) return result
  }
}
