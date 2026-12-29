import { TransferError } from '../services/transfers/types'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Request guards for the API, which acts with the terminal's Homebox token:
 * - Host allowlist (NUXT_ALLOWED_HOSTS) against DNS rebinding from a page on the internet.
 * - Writes accept only JSON from the terminal's own origin. A cross-site form or
 *   `no-cors` fetch cannot send `application/json`, and a CORS preflight is never answered.
 * - A body over 64 KB is refused before anyone parses it: sign-in is open to everybody on the network.
 */
export default defineEventHandler(async (event) => {
  if (!event.path.startsWith('/api/')) return

  const host = (getRequestHeader(event, 'host') ?? '').toLowerCase()
  if (allowedHosts().size && !isAllowedHost(host)) {
    throw toHttpError(new TransferError('VALIDATION', `Хост «${host}» не разрешён (NUXT_ALLOWED_HOSTS)`))
  }

  if (SAFE_METHODS.has(event.method)) return

  const type = getRequestHeader(event, 'content-type') ?? ''
  if (!type.toLowerCase().startsWith('application/json')) {
    throw toHttpError(new TransferError('VALIDATION', 'Ожидается JSON'))
  }
  const origin = getRequestHeader(event, 'origin')
  if (origin) {
    let originHost = ''
    try {
      originHost = new URL(origin).host.toLowerCase()
    }
    catch {
      // Opaque origin ("null") — never ours.
    }
    if (originHost !== host) throw toHttpError(new TransferError('VALIDATION', 'Запрос с чужого сайта отклонён'))
  }

  const body = await readLimitedBody(event)
  if (!body) {
    const data = { code: 'VALIDATION', message: 'Запрос больше 64 КБ' }
    throw createError({ statusCode: 413, statusMessage: data.code, message: data.message, data })
  }
  // `readBody` in the handlers takes it from here: the stream is already read.
  event._requestBody = body
})
