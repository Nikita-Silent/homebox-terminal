import type { TransferInput, TransferResult } from '#shared/types/terminal'

const post = (body: TransferInput) => $fetch<TransferResult>('/api/transfers', { method: 'POST', body })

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
 * Sends a transfer. A lost answer does not mean that nothing happened: the server is asked about the
 * operation first, and only one it never accepted is sent again, with the same `opId`.
 * `repeated`: an earlier answer to this very request was lost. A «NETWORK» failure leaves the outcome unknown.
 */
export async function sendTransfer(body: TransferInput, repeated = false): Promise<TransferResult> {
  if (!repeated) {
    try {
      return await post(body)
    }
    catch (e) {
      if (toApiError(e).code !== 'NETWORK') throw e
    }
  }
  return await findTransfer(body.opId) ?? await post(body)
}

/** What the employee sees while the outcome is unknown (`missing`: the server says it has no such operation). */
export function unknownOutcome(quantity: number, place: string | undefined, missing: boolean, button: string) {
  const what = `${quantity} шт. → «${place ?? 'выбранная полка'}»`
  return missing
    ? { kind: 'info' as const, title: 'Сервер не принял перемещение', message: `${what}. Нажмите «${button}»: дважды оно не выполнится.` }
    : { kind: 'pending' as const, title: 'Проверяем, выполнено ли', message: `${what}: ответ сервера не пришёл. Терминал проверяет сам, повторять не нужно.` }
}
