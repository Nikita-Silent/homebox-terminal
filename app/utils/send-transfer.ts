import type { TransferInput, TransferResult } from '#shared/types/terminal'

/** What became of an operation; `null` when the server has not accepted it. Rejects as «NETWORK» while that is unknown. */
export async function findTransfer(opId: string): Promise<TransferResult | null> {
  try {
    return await $fetch<TransferResult>(`/api/transfers/${opId}`)
  }
  catch (e) {
    if (toApiError(e).code === 'NOT_FOUND') return null
    throw new Error('The outcome of the transfer is not known', { cause: e })
  }
}

/**
 * Sends a transfer. A lost answer or a failure inside the server does not mean that nothing happened:
 * the server is asked about the operation first, and only a request it never got is sent again, with the
 * same `opId`. A «NETWORK» failure leaves the outcome unknown; after any other nothing was changed.
 */
export async function sendTransfer(body: TransferInput): Promise<TransferResult> {
  const { user } = useAuth()
  const sender = user.value?.id
  for (let repeated = false; ; repeated = true) {
    try {
      return await $fetch<TransferResult>('/api/transfers', { method: 'POST', body })
    }
    catch (e) {
      const { code } = toApiError(e)
      if (code !== 'NETWORK' && code !== 'INTERNAL') throw e
      const found = await findTransfer(body.opId)
      if (found) return found
      // Another employee may have signed in meanwhile: the move must not be made in their name.
      if (repeated || code === 'INTERNAL' || user.value?.id !== sender) throw e
    }
  }
}

/** What the employee sees while the outcome is unknown (`missing`: the server says it has no such operation). */
export function unknownOutcome(quantity: number, place: string | undefined, missing: boolean, button: string) {
  const what = `${quantity} шт. → «${place ?? 'выбранная полка'}»`
  return missing
    ? { kind: 'info' as const, title: 'Сервер не принял перемещение', message: `${what}. Нажмите «${button}»: дважды оно не выполнится.` }
    : { kind: 'pending' as const, title: 'Проверяем, выполнено ли', message: `${what}: ответ сервера не пришёл. Терминал проверяет сам, повторять не нужно.` }
}
