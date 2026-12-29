import type { ItemDetail } from '../../../../shared/types/terminal'
import { toItemDetail } from '../../../homebox/mappers'

export default defineTerminalHandler(async (event): Promise<ItemDetail> => {
  const { entity, path } = await loadItemWithPath(getIdParam(event))
  return toItemDetail(entity, path)
})
