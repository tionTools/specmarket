export function quote(
  price: number,
  fx: number,
  cost: number,
  minimum: number,
  fee: number,
  delivery: number | null,
  target: number,
) {
  if (
    ![price, fx, cost, minimum, fee, delivery ?? 0, target].every(Number.isFinite) ||
    price <= 0 ||
    fx <= 0 ||
    cost < 0 ||
    minimum < 0 ||
    fee < 0 ||
    (delivery ?? 0) < 0 ||
    target < 0
  )
    return null
  const cents = (p: number) => Math.round(p * fx * 100 + 1e-8)
  const min = Math.round(minimum * 100)
  const quantity = (p: number) => Math.max(1, Math.ceil(min / cents(p)))
  if (!cents(price)) return null
  const q = quantity(price),
    total = (q * cents(price)) / 100,
    shipping = delivery ?? (total >= 700 ? 30 : 10),
    profit = total * (1 - fee / 100) - cost * q - shipping,
    margin = (100 * profit) / total
  let suggested: number | null = null
  const share = 1 - (fee + target) / 100
  if (margin + 1e-8 < target && share > 0) {
    // Search each constant-quantity interval. Delivery can fall again when quantity drops.
    const native = (kop: number) => Math.ceil((kop - 0.5) / fx - 1e-8)
    let start = Math.ceil(price * 100 - 1e-8)
    for (let i = 0; i < 10000; i++) {
      const n = quantity(start / 100)
      if (!Number.isFinite(n)) break
      const end = n === 1 ? Infinity : native(Math.ceil(min / (n - 1)))
      for (const ship of delivery === null ? [10, 30] : [delivery]) {
        const required = Math.ceil(((cost + ship / n) * 100) / share - 1e-8)
        const candidate = Math.max(start, native(required)) / 100
        if (candidate * 100 >= end - 1e-7 || cents(candidate) < required) continue
        if (delivery === null && ship === 10 && cents(candidate) * n >= 70000) continue
        suggested = candidate
        break
      }
      if (suggested !== null || !Number.isFinite(end)) break
      start = end
    }
  }
  return {
    q,
    total,
    shipping,
    profit: profit / q,
    margin,
    suggested,
    next: suggested ? quantity(suggested) : null,
  }
}
