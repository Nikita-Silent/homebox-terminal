import type { H3Event } from 'h3'
import { z } from 'zod'

/**
 * Ids of Homebox records and operations. Anything else is rejected before it reaches a Homebox URL.
 * Homebox takes both cases for one record; locks and the journal compare text, so there is one spelling.
 */
export const Uuid = z.uuid().toLowerCase()

export const TransferPreviewSchema = z.object({
  itemId: Uuid,
  targetLocationId: Uuid,
  quantity: z.number().finite(),
  expectedQuantity: z.number().finite(),
  expectedLocationId: Uuid.nullable(),
})

export const TransferSchema = TransferPreviewSchema.extend({
  opId: Uuid,
  mergeIntoId: Uuid.nullable(),
})

const IdParam = z.object({ id: Uuid })

/** The `[id]` route parameter, validated as a Homebox UUID. */
export function getIdParam(event: H3Event): string {
  return parseWith(IdParam, { id: getRouterParam(event, 'id') }).id
}

export const OpIdParam = z.object({ opId: Uuid })
