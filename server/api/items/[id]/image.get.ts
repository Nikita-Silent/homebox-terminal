import { z } from 'zod'
import { HomeboxError } from '../../../homebox/client'
import { TransferError } from '../../../services/transfers/types'

// Raster formats only: an SVG "photo" would run its scripts on the terminal's origin.
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])

const Query = z.object({
  size: z.enum(['thumb', 'full']).default('full'),
  // Cache key only (the photo's id); the photo itself is always read from Homebox.
  v: z.string().max(64).optional(),
})

/**
 * Proxies the item's primary photo, so the browser never needs the Homebox token.
 * `size=thumb` serves Homebox's small WebP for lists, falling back to the photo itself.
 */
export default defineTerminalHandler(async (event) => {
  const id = getIdParam(event)
  const { size, v } = parseWith(Query, getQuery(event))
  const homebox = useHomebox()
  const entity = await homebox.getEntity(id)
  if (!entity.imageId) throw new TransferError('NOT_FOUND', 'У оборудования нет фото')

  const thumbnailId = size === 'thumb' ? entity.attachments?.find(a => a.id === entity.imageId)?.thumbnail?.id : undefined
  const thumbnail = thumbnailId
    ? await homebox.getAttachment(entity.id, thumbnailId).catch((error) => {
        // Homebox 0.27.1 answers 500, not 404, when the thumbnail's file is gone. If it is Homebox that is broken, the photo fails too.
        if (error instanceof HomeboxError && (error.isNotFound || error.status === 500)) return null
        throw error
      })
    : null
  const response = thumbnail ?? await homebox.getAttachment(entity.id, entity.imageId)
  const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (!IMAGE_TYPES.has(type)) throw new TransferError('NOT_FOUND', 'Вложение не является фотографией')

  setResponseHeaders(event, {
    'Content-Type': type,
    // A versioned URL never changes its content; an unversioned one, or a photo in place of its missing thumbnail, is rechecked soon.
    'Cache-Control': v === entity.imageId && (size === 'full' || thumbnail) ? 'private, max-age=86400, immutable' : 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'default-src \'none\'; sandbox',
  })
  return new Uint8Array(await response.arrayBuffer())
})
