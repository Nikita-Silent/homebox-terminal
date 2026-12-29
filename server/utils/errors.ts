import type { H3Event } from 'h3'
import type { ZodType } from 'zod'
import type { TerminalErrorCode } from '../../shared/types/terminal'
import { HomeboxError } from '../homebox/client'
import { TransferError } from '../services/transfers/types'

const STATUS_BY_CODE: Record<TerminalErrorCode, number> = {
  HOMEBOX_UNAVAILABLE: 503,
  HOMEBOX_UNAUTHORIZED: 502,
  NOT_FOUND: 404,
  VALIDATION: 422,
  STALE: 409,
  BUSY: 409,
  OP_CONFLICT: 409,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  WRONG_PIN: 422,
  LOCKED: 429,
  INTERNAL: 500,
}

interface TerminalError {
  code: TerminalErrorCode
  message: string
}

/** SQLITE_READONLY, SQLITE_IOERR, SQLITE_FULL, SQLITE_CANTOPEN: the low byte of the extended code. */
function isJournalUnwritable(error: unknown) {
  return [8, 10, 13, 14].includes(((error as { errcode?: number } | null)?.errcode ?? 0) & 0xFF)
}

/** Stable code and message of a failure, for the UI and for MCP clients. Homebox's own text is never passed on. */
export function toTerminalError(error: unknown): TerminalError {
  if (error instanceof TransferError) return { code: error.code, message: error.message }
  if (error instanceof HomeboxError) {
    if (error.status === 401 || error.status === 403) {
      return { code: 'HOMEBOX_UNAUTHORIZED', message: 'Homebox отклонил ключ доступа. Проверьте NUXT_HOMEBOX_TOKEN.' }
    }
    if (error.isNotFound) return { code: 'NOT_FOUND', message: 'Не найдено в Homebox' }
    if (error.status === 0 || error.status >= 500) {
      return { code: 'HOMEBOX_UNAVAILABLE', message: 'Homebox недоступен. Проверьте сеть и повторите.' }
    }
    return { code: 'INTERNAL', message: `Homebox отклонил запрос (код ${error.status})` }
  }
  console.error(error)
  if (isJournalUnwritable(error)) return { code: 'INTERNAL', message: 'Терминал не может записать журнал: проверьте место на диске сервера' }
  return { code: 'INTERNAL', message: 'Внутренняя ошибка сервера' }
}

/** Converts service and Homebox errors into HTTP errors with a stable `data.code` for the UI. */
export function toHttpError(error: unknown) {
  if (error && typeof error === 'object' && 'statusCode' in error) return error
  const { code, message } = toTerminalError(error)
  return createError({ statusCode: STATUS_BY_CODE[code], statusMessage: code, message, data: { code, message } })
}

/** Wraps a handler so every failure is reported in the terminal error format. */
export function defineTerminalHandler<T>(handler: (event: H3Event) => Promise<T>) {
  return defineEventHandler(async (event) => {
    try {
      return await handler(event)
    }
    catch (error) {
      throw toHttpError(error)
    }
  })
}

export function parseWith<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw new TransferError('VALIDATION', `Некорректный запрос: ${issue?.path.join('.') || 'тело'} — ${issue?.message}`)
  }
  return result.data
}
