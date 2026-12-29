import type { ItemSummary, TransferInput } from '#shared/types/terminal'

export const CART_LIMIT = 30

export interface CartLine {
  /** Snapshot of the item as the employee last saw it; refreshed when the cart opens. */
  item: ItemSummary
  quantity: number
  /**
   * Sent, and the answer has not come yet. Survives a page reload, so the line is never moved twice.
   * A move from the item's own screen waits for its answer here too.
   */
  sent?: TransferInput
}

export type CartAddResult = 'added' | 'exists' | 'full'

/**
 * Items collected to move together to one place. Kept in the browser per employee
 * (see plugins/cart.client.ts); the server only ever sees ordinary single transfers.
 */
export function useCart() {
  const lines = useState<CartLine[]>('cart:lines', () => [])

  function add(item: ItemSummary): CartAddResult {
    if (lines.value.some(line => line.item.id === item.id)) return 'exists'
    if (lines.value.length >= CART_LIMIT) return 'full'
    // Quantity-tracked records start at 1 piece: taking everything must be a deliberate choice.
    lines.value = [...lines.value, { item, quantity: item.quantity > 1 ? 1 : item.quantity }]
    return 'added'
  }

  /** Remembers a move as sent. A record that is not in the cart joins it, even a full one, until the answer comes. */
  function markSent(item: ItemSummary, sent: TransferInput) {
    const line = lines.value.find(line => line.item.id === item.id)
    if (line) line.sent = sent
    else lines.value = [...lines.value, { item, quantity: sent.quantity, sent }]
  }

  function remove(itemId: string) {
    lines.value = lines.value.filter(line => line.item.id !== itemId)
  }

  function clear() {
    lines.value = []
  }

  /**
   * Undo of a removal: `before` is the cart as it was. Its lines come back in their old order and
   * with their quantities; anything scanned in since stays after them. Only the latter are cut at the
   * limit: `before` may hold 31 lines, the last one sent and waiting for its answer.
   */
  function restore(before: CartLine[]) {
    const added = lines.value.filter(line => !before.some(b => b.item.id === line.item.id))
    lines.value = [...before, ...added.slice(0, Math.max(0, CART_LIMIT - before.length))]
  }

  const count = computed(() => lines.value.length)
  const has = (itemId: string) => lines.value.some(line => line.item.id === itemId)

  return { lines, count, add, markSent, remove, clear, restore, has }
}
