import type { ItemSearchResult, LocationContents, LocationNode } from '../../shared/types/terminal'
import type { HbEntitySummary } from '../homebox/types'
import { toItemSummary, toLocationTree } from '../homebox/mappers'
import { TransferError } from '../services/transfers/types'

// Reads shared by the terminal API and MCP.

const LIMIT = 50

/** Search by name, model, serial number or asset id (UID), through Homebox's own search. */
export async function searchItems(q: string): Promise<ItemSearchResult> {
  const [byAsset, found] = await Promise.all([
    looksLikeAssetId(q) ? useHomebox().getByAssetId(q).then(withPhotos) : Promise.resolve([]),
    useHomebox().listItems({ q, pageSize: LIMIT }),
  ])

  const seen = new Set<string>()
  const merged: HbEntitySummary[] = []
  for (const item of [...byAsset, ...(found.items ?? [])]) {
    if (item.entityType.isLocation || item.archived || seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }

  return { items: merged.slice(0, LIMIT).map(toItemSummary), total: found.total }
}

/** The raw item and its path; each caller picks the fields it shows. */
export async function loadItemWithPath(id: string) {
  const homebox = useHomebox()
  const [entity, path] = await Promise.all([homebox.getEntity(id), homebox.getPath(id)])
  if (entity.entityType.isLocation) throw new TransferError('NOT_FOUND', 'Это локация, а не оборудование')
  return { entity, path }
}

/** What lies directly in a location: its sublocations and its items. */
export async function getLocationContents(id: string): Promise<LocationContents & { description: string }> {
  const homebox = useHomebox()
  const [location, path, tree, list] = await Promise.all([
    homebox.getEntity(id),
    homebox.getPath(id),
    homebox.getLocationTree(),
    homebox.listItems({ parentIds: [id], pageSize: 1000 }),
  ])
  if (!location.entityType.isLocation) throw new TransferError('NOT_FOUND', 'Это не локация')

  const find = (nodes: LocationNode[]): LocationNode | null => {
    for (const node of nodes) {
      if (node.id === location.id) return node
      const found = find(node.children)
      if (found) return found
    }
    return null
  }
  const node = find(toLocationTree(tree))
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'ru', { numeric: true })

  return {
    location: { id: location.id, name: location.name },
    description: location.description,
    path: path.map(p => ({ id: p.id, name: p.name })),
    sublocations: (node?.children ?? []).map(c => ({ id: c.id, name: c.name })).sort(byName),
    items: (list.items ?? [])
      .filter(item => !item.entityType.isLocation && !item.archived && item.parent?.id === location.id)
      .sort(byName)
      .map(toItemSummary),
  }
}
