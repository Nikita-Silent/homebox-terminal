import type { TransferResult } from '../../../shared/types/terminal'
import { TransferError } from '../../services/transfers/types'

export default defineTerminalHandler(async (event): Promise<TransferResult> => {
  const user = requireUser(event)
  const result = await useTransferService().getResult(parseWith(OpIdParam, { opId: getRouterParam(event, 'opId') }).opId)
  // Someone else's operation is not reported to staff; records without an author are for the admin.
  if (!result || (user.role !== 'admin' && result.actor?.id !== user.id)) throw new TransferError('NOT_FOUND', 'Операция не найдена')
  return result
})
