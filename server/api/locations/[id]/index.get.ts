import type { LocationContents } from '../../../../shared/types/terminal'

export default defineTerminalHandler(async (event): Promise<LocationContents> => {
  const { description: _, ...contents } = await getLocationContents(getIdParam(event))
  return contents
})
