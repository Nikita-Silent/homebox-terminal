import { z } from 'zod'
import type { TransferCheck, TransferPreviewInput } from '../../../shared/types/terminal'

/** Lines of a cart; well over its limit, because moves with a lost answer join even a full one. */
const Lines = z.array(z.unknown()).min(1).max(100)

function readLine(line: unknown): { input: TransferPreviewInput, error?: undefined } | { input?: undefined, error: TransferCheck['error'] & {} } {
  try {
    return { input: parseWith(TransferPreviewSchema, line) }
  }
  catch (error) {
    return { error: toTerminalError(error) }
  }
}

/** Previews of a whole cart in one request, in the order asked. A line that is malformed or cannot move does not fail the others. */
export default defineTerminalHandler(async (event): Promise<TransferCheck[]> => {
  const lines = parseWith(Lines, await readBody(event)).map(readLine)
  const checks = (await useTransferService().previewAll(lines.flatMap(line => line.input ?? []))).values()
  return lines.map(({ error }) => {
    if (error) return { error }
    const check = checks.next().value!
    return check.status === 'fulfilled' ? { preview: check.value } : { error: toTerminalError(check.reason) }
  })
})
