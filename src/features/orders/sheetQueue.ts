import type { Order } from './types'
import { normalizeCurrencyDate } from '@/features/prices/currencyRates'
type Ack = { ok: boolean; paused?: boolean; warning?: boolean }
export function sheetQueue(
  send: (ids: string[], deleted: Record<string, string>) => Promise<Ack>,
  warn: (s: string) => void,
) {
  let scope = '',
    timer = 0,
    busy = false,
    delay = 3000,
    chain = Promise.resolve()
  const pending = new Map<string, string>()
  const schedule = (ms: number) => {
    window.clearTimeout(timer)
    if (pending.size && scope) timer = window.setTimeout(flush, ms)
  }
  async function flush() {
    if (!scope || busy || !pending.size) return
    const batch = [...pending].slice(0, 50),
      owner = scope
    busy = true
    try {
      const deleted = Object.fromEntries(
        batch.filter(([, v]) => v.startsWith('delete:')).map(([id, v]) => [id, v.slice(7)]),
      )
      const ack = await send(
        batch.map(([id]) => id),
        deleted,
      )
      if (scope !== owner) return
      if (!ack.ok) {
        if (ack.paused) {
          warn(
            'Google Таблицы: проверьте настройки и журнал Apps Script. Изменения ожидают отправки.',
          )
          return
        }
        throw Error()
      }
      for (const [id, hash] of batch) {
        if (hash.startsWith('delete:')) {
          localStorage.removeItem(owner + id)
          localStorage.removeItem(owner + 'delete:' + id)
        } else localStorage.setItem(owner + id, hash)
        if (pending.get(id) === hash) pending.delete(id)
      }
      if (ack.warning) warn('Google Таблицы: проверьте расходы и прибыль в журнале Apps Script.')
      delay = 3000
      schedule(500)
    } catch {
      if (owner !== scope) return
      warn('Google Таблицы: изменения ожидают отправки. Повтор при восстановлении связи.')
      if (delay <= 60000) {
        schedule(delay)
        delay *= 3
      }
    } finally {
      busy = false
      if (owner !== scope) schedule(1000)
    }
  }
  function enqueue(uid: string, list: Order[]) {
    const prefix = 'sheet:2027:' + uid + ':'
    if (scope !== prefix) {
      pending.clear()
      scope = prefix
      delay = 3000
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith(prefix + 'delete:'))
          pending.set(k.slice((prefix + 'delete:').length), 'delete:' + localStorage.getItem(k))
      }
      schedule(1500)
    }
    const changes = list
      .filter((o) => o.remoteId && normalizeCurrencyDate(o.date).startsWith('2027-'))
      .map((o) => ({
        id: o.remoteId!,
        data: JSON.stringify([
          o.date,
          o.displayNumber ?? o.id,
          o.platform,
          o.status,
          o.delivery.ttn,
          o.delivery.paymentMethod,
          o.delivery.trackingNormalizedStatus === 'deleted',
          o.shipping,
          o.acquiring,
          o.extraExpenses ?? 0,
          o.paymentAmount ?? 0,
          o.products.map((p) => [
            p.name,
            p.size,
            p.quantity,
            p.price,
            p.cost,
            p.royaltyAmount,
            p.royaltyPercent,
            p.returnedQuantity ?? 0,
          ]),
        ]),
        eligible: !!o.delivery.ttn.trim() && o.delivery.trackingNormalizedStatus !== 'deleted',
      }))
    if (!changes.length) return
    chain = chain
      .then(async () => {
        const hashes = await Promise.all(
          changes.map(async (c) =>
            Array.from(
              new Uint8Array(
                await crypto.subtle.digest('SHA-256', new TextEncoder().encode(c.data)),
              ),
            ).join('.'),
          ),
        )
        if (scope !== prefix) return
        changes.forEach(({ id, eligible }, i) => {
          if (pending.get(id)?.startsWith('delete:')) return
          const hash = hashes[i]!
          if (!eligible) {
            pending.delete(id)
            localStorage.removeItem(prefix + id)
          } else if (pending.has(id) || localStorage.getItem(prefix + id) !== hash)
            pending.set(id, hash)
        })
        schedule(1500)
      })
      .catch(() => warn('Google Таблицы: не удалось подготовить очередь.'))
  }
  return {
    enqueue,
    remove(uid: string, order: Order) {
      const date = normalizeCurrencyDate(order.date)
      if (!order.remoteId || !date.startsWith('2027-')) return
      enqueue(uid, [])
      const month = date.slice(5, 7)
      pending.set(order.remoteId, 'delete:' + month)
      schedule(1500)
      try {
        localStorage.setItem(scope + 'delete:' + order.remoteId, month)
      } catch {
        warn('Не удалось сохранить очередь удаления Google Таблиц')
      }
    },
    stop() {
      scope = ''
      pending.clear()
      window.clearTimeout(timer)
    },
  }
}
