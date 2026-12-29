import { z } from 'zod'
import type { TransferCheck } from '../../../shared/types/terminal'

/** Lines of a cart; well over its limit, because moves with a lost answer join even a full one. */
const Body = z.array(TransferPreviewSchema).min(1).max(100)

/** Previews of a whole cart in one request, in the order asked. A line that cannot move does not fail the others. */
export default defineTerminalHandler(async (event): Promise<TransferCheck[]> => {
  const checks = await useTransferService().previewAll(parseWith(Body, await readBody(event)))
  return checks.map(check => check.status === 'fulfilled' ? { preview: check.value } : { error: toTerminalError(check.reason) })
})
