import { z } from 'zod'
import type { ItemSearchResult } from '../../../shared/types/terminal'

const Query = z.object({ q: z.string().trim().min(1).max(200) })

export default defineTerminalHandler(async (event): Promise<ItemSearchResult> => {
  const { items, total } = await searchItems(parseWith(Query, getQuery(event)).q)
  return { items, total }
})
