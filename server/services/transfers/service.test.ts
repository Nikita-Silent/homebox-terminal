import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TransferInput } from '../../../shared/types/terminal'
import { HomeboxError } from '../../homebox/client'
import { createFakeHomebox } from './fake-homebox'
import { createSqliteJournal } from './journal'
import { copyMarker, createTransferService } from './service'

let hb: ReturnType<typeof createFakeHomebox>
let journal: ReturnType<typeof createSqliteJournal>
let service: ReturnType<typeof createTransferService>
let opCounter = 0
let clock: number

const ACTOR = { id: 'user-1', name: 'Тест' }

function input(overrides: Partial<TransferInput> = {}): TransferInput {
  return {
    opId: `op-${++opCounter}`,
    itemId: 'switches',
    targetLocationId: 'shelf-b',
    quantity: 1,
    expectedQuantity: 3,
    expectedLocationId: 'shelf-a',
    mergeIntoId: null,
    ...overrides,
  }
}

/** Fails the given call once: either before it reaches Homebox, or after it was applied (lost response). */
function failOnce(method: string, when: 'before' | 'after', status = 0, match?: (args: unknown[]) => boolean) {
  let fired = false
  hb.setFault((m, args, w) => {
    if (!fired && m === method && w === when && (!match || match(args))) {
      fired = true
      throw new HomeboxError(status, 'injected failure')
    }
  })
}

beforeEach(() => {
  hb = createFakeHomebox()
  hb.addLocation('wh1', 'Склад 1')
  hb.addLocation('shelf-a', 'Полка 01', 'wh1')
  hb.addLocation('wh2', 'Склад 2')
  hb.addLocation('shelf-b', 'Полка 01', 'wh2')
  hb.addItem('switches', 'D-Link DGS-1005C', 'shelf-a', {
    quantity: 3,
    manufacturer: 'D-Link',
    modelNumber: 'DGS-1005C',
    notes: 'партия 2025',
    fields: [{ name: 'Инв. номер', type: 'text', textValue: 'INV-42' }],
  })
  hb.addItem('router', 'TP-Link ER605', 'shelf-a', { quantity: 1, modelNumber: 'ER605', manufacturer: 'TP-Link' })
  journal = createSqliteJournal(':memory:')
  clock = Date.parse('2026-10-15T09:00:00Z')
  service = restart()
})

afterEach(() => vi.unstubAllGlobals())

const restart = () => createTransferService({ homebox: hb.port, journal, now: () => new Date(clock) })

// Business rules (what moves where, when records merge) are specified in logic/features/*.feature.
// These tests cover API-level guards and saga internals the scenarios don't reach.

describe('API guards', () => {
  it.each([
    [{ quantity: -1 }, 'VALIDATION'],
    [{ quantity: 1.5 }, 'VALIDATION'],
    [{ targetLocationId: 'router' }, 'VALIDATION'],
    [{ targetLocationId: 'missing' }, 'NOT_FOUND'],
    [{ itemId: 'missing' }, 'NOT_FOUND'],
    [{ expectedLocationId: 'shelf-b' }, 'STALE'],
  ] as const)('rejects %o with %s and changes nothing', async (overrides, code) => {
    await expect(service.execute(input(overrides), ACTOR)).rejects.toMatchObject({ code })
    expect(hb.get('switches')).toMatchObject({ quantity: 3, parent: { id: 'shelf-a' } })
    expect(hb.items()).toHaveLength(2)
  })

  it('rejects a partial transfer of a fractional quantity', async () => {
    hb.get('switches')!.quantity = 2.5
    await expect(service.execute(input({ expectedQuantity: 2.5 }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
  })

  it('rejects a forced merge into a different product', async () => {
    hb.addItem('other', 'D-Link DGS-1008A', 'shelf-b', { quantity: 5, manufacturer: 'D-Link', modelNumber: 'DGS-1008A' })

    await expect(service.execute(input({ mergeIntoId: 'other' }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(hb.get('other')!.quantity).toBe(5)
  })

  it('rejects a forced merge into or from a ×1 record', async () => {
    hb.addItem('single', 'D-Link DGS-1005C', 'shelf-b', { quantity: 1, manufacturer: 'D-Link', modelNumber: 'DGS-1005C' })
    hb.addItem('many', 'TP-Link ER605', 'shelf-b', { quantity: 4, manufacturer: 'TP-Link', modelNumber: 'ER605' })

    await expect(service.execute(input({ mergeIntoId: 'single' }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(service.execute(input({ itemId: 'router', quantity: 1, expectedQuantity: 1, mergeIntoId: 'many' }), ACTOR))
      .rejects.toMatchObject({ code: 'VALIDATION' })
    expect(hb.get('single')!.quantity).toBe(1)
    expect(hb.get('many')!.quantity).toBe(4)
  })

  it('moves a whole quantity record itself when no merge is requested', async () => {
    hb.addItem('clips', 'Крокодилы', 'shelf-a', { quantity: 50 })
    hb.addItem('clips-b', 'Крокодилы', 'shelf-b', { quantity: 25 })
    const result = await service.execute(input({ itemId: 'clips', quantity: 50, expectedQuantity: 50 }), ACTOR)

    expect(result).toMatchObject({ kind: 'whole', sourceRemoved: false })
    expect(hb.get('clips')).toMatchObject({ quantity: 50, parent: { id: 'shelf-b' } })
  })

  it('returns the full target path in the preview', async () => {
    const { mergeIntoId: _, opId: __, ...previewInput } = input()
    const preview = await service.preview(previewInput)

    expect(preview.target.path.map(p => p.name)).toEqual(['Склад 2', 'Полка 01'])
  })
})

describe('idempotency', () => {
  it('runs concurrent duplicates of one request only once', async () => {
    const request = input()
    const results = await Promise.all([service.execute(request, ACTOR), service.execute(request, ACTOR), service.execute(request, ACTOR)])

    expect(new Set(results.map(r => r.target!.id)).size).toBe(1)
    expect(hb.get('switches')!.quantity).toBe(2)
    expect(hb.items()).toHaveLength(3)
  })

  it('rejects a reused opId with different parameters', async () => {
    const request = input()
    await service.execute(request, ACTOR)

    await expect(service.execute({ ...request, quantity: 2, expectedQuantity: 2 }, ACTOR))
      .rejects.toMatchObject({ code: 'OP_CONFLICT' })
  })
})

describe('saga failures and recovery', () => {
  it('fails cleanly when Homebox goes down before any write', async () => {
    hb.addItem('switches-b', 'D-Link DGS-1005C', 'shelf-b', { quantity: 2, manufacturer: 'D-Link', modelNumber: 'DGS-1005C' })
    // The saga's first request (reading the merge target) fails after planning succeeded.
    let reads = 0
    hb.setFault((m, args, w) => {
      if (m === 'getEntity' && args[0] === 'switches-b' && w === 'before' && ++reads === 2) throw new HomeboxError(0, 'down')
    })
    const result = await service.execute(input({ mergeIntoId: 'switches-b' }), ACTOR)

    expect(result.status).toBe('failed')
    expect(hb.get('switches')!.quantity).toBe(3)
    expect(hb.get('switches-b')!.quantity).toBe(2)
  })

  it('fails cleanly when Homebox rejects the first write', async () => {
    failOnce('patchEntity', 'before', 400)
    const result = await service.execute(input({ itemId: 'router', quantity: 1, expectedQuantity: 1 }), ACTOR)

    expect(result.status).toBe('failed')
    expect(hb.get('router')!.parent!.id).toBe('shelf-a')
  })

  it('keeps an in-doubt first write pending and completes it exactly once', async () => {
    // Network error on duplicate: Homebox may or may not have created the copy.
    failOnce('duplicateEntity', 'before')
    const request = input()
    expect((await service.execute(request, ACTOR)).status).toBe('pending')

    clock += 120_000
    expect((await service.execute(request, ACTOR)).status).toBe('done')
    expect(hb.items()).toHaveLength(3)
    expect(hb.get('switches')!.quantity).toBe(2)
  })

  it('finishes a split interrupted before the rename', async () => {
    failOnce('renameEntity', 'before')
    const request = input()
    expect((await service.execute(request, ACTOR)).status).toBe('pending')
    expect(hb.items().some(i => i.name.startsWith(copyMarker(request.opId)))).toBe(true)

    expect((await service.execute(request, ACTOR)).status).toBe('done')
    expect(hb.items().map(i => i.name)).not.toContainEqual(expect.stringContaining('[hbt:'))
  })

  it('keeps the remainder instead of deleting when stock was added meanwhile', async () => {
    hb.addItem('clips', 'Крокодилы', 'shelf-a', { quantity: 50 })
    hb.addItem('clips-b', 'Крокодилы', 'shelf-b', { quantity: 25 })
    failOnce('patchEntity', 'after', 0, ([p]) => (p as { id: string }).id === 'clips-b')
    const request = input({ itemId: 'clips', quantity: 50, expectedQuantity: 50, mergeIntoId: 'clips-b' })
    expect((await service.execute(request, ACTOR)).status).toBe('pending')
    hb.get('clips')!.quantity = 53 // someone added 3 in Homebox before the saga resumed

    const result = await service.execute(request, ACTOR)
    expect(result).toMatchObject({ status: 'done', sourceRemoved: false, source: { quantity: 3 } })
    expect(hb.get('clips')!.quantity).toBe(3)
    expect(hb.get('clips-b')!.quantity).toBe(75)
  })

  it('keeps the journal across service restarts', async () => {
    failOnce('patchEntity', 'before', 503, ([p]) => (p as { id: string }).id === 'switches')
    const request = input()
    await service.execute(request, ACTOR)

    const restarted = createTransferService({ homebox: hb.port, journal })
    const [result] = await restarted.resumePending()
    expect(result).toMatchObject({ opId: request.opId, status: 'done' })
    expect(hb.get('switches')!.quantity).toBe(2)
  })
})

describe('a fractional quantity', () => {
  const cable = (extra: Partial<TransferInput> = {}) => input({ itemId: 'cable', quantity: 2.5, expectedQuantity: 2.5, ...extra })
  beforeEach(() => {
    hb.addItem('cable', 'Кабель', 'shelf-a', { quantity: 2.5 })
  })

  it('moves as a whole, and the journal keeps it', async () => {
    const { opId: _op, mergeIntoId: _merge, ...preview } = cable()
    expect(await service.preview(preview)).toMatchObject({ kind: 'whole', quantity: 2.5, mergeCandidates: [] })
    expect(await service.execute(cable(), ACTOR)).toMatchObject({ status: 'done', kind: 'whole', quantity: 2.5, target: { quantity: 2.5 } })
    expect(hb.get('cable')).toMatchObject({ quantity: 2.5, parent: { id: 'shelf-b' } })
    expect(journal.listByStatus('done')[0]!.plan.quantity).toBe(2.5)
  })

  it('is neither divided nor merged, and nothing is added to it', async () => {
    for (const quantity of [1, 1.5]) await expect(service.execute(cable({ quantity }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(service.execute(input({ quantity: 1.5 }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    hb.addItem('whole-b', 'Кабель', 'shelf-b', { quantity: 5 })
    const { opId: _op, mergeIntoId: _merge, ...preview } = cable()
    expect(await service.preview(preview)).toMatchObject({ kind: 'whole', mergeCandidates: [] })
    await expect(service.execute(cable({ mergeIntoId: 'whole-b' }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    const back = { itemId: 'whole-b', targetLocationId: 'shelf-a', quantity: 2, expectedQuantity: 5, expectedLocationId: 'shelf-b' }
    expect(await service.preview(back)).toMatchObject({ kind: 'split', mergeCandidates: [] })
    await expect(service.execute(input({ ...back, mergeIntoId: 'cable' }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    expect([hb.get('cable')!.quantity, hb.get('whole-b')!.quantity]).toEqual([2.5, 5])
  })
})

/** Total over all records of the product, half-made copies included. */
const total = (name: string) => hb.items().filter(i => i.name.endsWith(name)).reduce((sum, i) => sum + i.quantity, 0)

describe('a container with items inside', () => {
  beforeEach(() => {
    hb.addItem('box', 'Ящик', 'shelf-a', { quantity: 3 })
    hb.addItem('box-b', 'Ящик', 'shelf-b', { quantity: 2 })
  })
  const boxMove = (extra: Partial<TransferInput> = {}) => input({ itemId: 'box', quantity: 3, ...extra })

  it.each([
    ['an ordinary item', {}],
    ['an archived item', { archived: true }],
    ['an item with its own storage place', { locationId: 'shelf-b' }],
  ])('is not merged away or split because of %s', async (_, extra) => {
    hb.addItem('drill', 'Дрель', 'box', extra)
    await expect(service.execute(boxMove({ mergeIntoId: 'box-b' }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(service.execute(boxMove({ quantity: 1 }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    const { opId: _op, mergeIntoId: _merge, ...whole } = boxMove()
    expect(await service.preview(whole)).toMatchObject({ kind: 'whole', mergeCandidates: [] })
    expect(hb.get('box')!.quantity).toBe(3)
    expect(hb.get('box-b')!.quantity).toBe(2)
  })

  it('is recognised by an item far down a long list', async () => {
    for (let i = 0; i < 1001; i++) hb.addItem(`screw-${i}`, `Винт ${i}`, 'shelf-b')
    hb.addItem('drill', 'Дрель', 'box')
    await expect(service.execute(boxMove({ quantity: 1 }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
  })

  it('is looked up once for a whole cart, and anew for every check and every move', async () => {
    const reads: string[] = []
    hb.setFault((method, args, when) => {
      if (when === 'before' && method === 'listItems' && !(args[0] as { parentIds?: string[] }).parentIds) reads.push(method)
    })
    const { opId: _op, mergeIntoId: _merge, ...preview } = boxMove({ quantity: 1 })
    await service.previewAll(Array.from({ length: 30 }, () => preview))
    expect(reads).toHaveLength(1)
    // Something is put into the box between two checks: the second one sees it.
    hb.addItem('drill', 'Дрель', 'box')
    expect(await service.previewAll([preview])).toMatchObject([{ status: 'rejected', reason: { code: 'VALIDATION' } }])
    expect(reads).toHaveLength(2)
    const move = service.execute(boxMove({ quantity: 1 }), ACTOR)
    await Promise.all([service.previewAll([preview, preview]), expect(move).rejects.toMatchObject({ code: 'VALIDATION' })])
    expect(reads).toHaveLength(4)
  })

  it('is checked in a cart without asking twice what its lines share, a few requests at a time', async () => {
    const previews = Array.from({ length: 30 }, (_, i) => {
      hb.addItem(`cable-${i}`, `Кабель ${i}`, 'shelf-a', { quantity: 5 })
      return { itemId: `cable-${i}`, targetLocationId: 'shelf-b', quantity: 1, expectedQuantity: 5, expectedLocationId: 'shelf-a' }
    })
    let reads = 0
    let running = 0
    let most = 0
    const slow = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => async (...args: A) => {
      reads++
      most = Math.max(most, ++running)
      await new Promise(resolve => setTimeout(resolve, 1))
      running--
      return read(...args)
    }
    const port = { ...hb.port, getEntity: slow(hb.port.getEntity), listItems: slow(hb.port.listItems), getPath: slow(hb.port.getPath) }
    const checks = await createTransferService({ homebox: port, journal }).previewAll(previews)
    expect(checks.map(check => check.status === 'fulfilled' && check.value.item.id)).toEqual(previews.map(p => p.itemId))
    // Every item, then once: the shelf, its items, the full list, the paths of both shelves.
    expect(reads).toBe(30 + 5)
    expect(most).toBeLessThanOrEqual(6)
  })

  it.each([500, 0])('is checked in a cart in spite of one failed read of the shelf (status %i)', async (status) => {
    const { opId: _op, mergeIntoId: _merge, ...preview } = input()
    failOnce('getEntity', 'before', status, ([id]) => id === 'shelf-b')
    const checks = await service.previewAll([preview, preview, preview])
    expect(checks.map(check => check.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
  })

  it.each([404, 401, 429])('is refused in a cart at once when Homebox answers %i', async (status) => {
    const { opId: _op, mergeIntoId: _merge, ...preview } = input()
    let asked = 0
    hb.setFault((method, args, when) => {
      if (when !== 'before' || method !== 'getEntity' || args[0] !== 'shelf-b') return
      asked++
      throw new HomeboxError(status, 'refused')
    })
    expect(await service.previewAll([preview, preview])).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }])
    expect(asked).toBe(1)
  })

  it('is not deleted when something was put into it during the merge', async () => {
    failOnce('patchEntity', 'after')
    const request = boxMove({ mergeIntoId: 'box-b' })
    expect((await service.execute(request, ACTOR)).status).toBe('pending')
    hb.addItem('drill', 'Дрель', 'box')
    expect((await service.execute(request, ACTOR))).toMatchObject({ status: 'needs_attention', message: expect.stringContaining('вложенные') })
    expect(hb.get('box')).toBeDefined()
  })

  it('stays when its contents cannot be read', async () => {
    hb.addItem('drill', 'Дрель', 'box')
    failOnce('listItems', 'before', 500)
    await expect(service.execute(boxMove({ mergeIntoId: 'box-b' }), ACTOR)).rejects.toBeInstanceOf(HomeboxError)
    expect(hb.get('box-b')!.quantity).toBe(2)
  })
})

describe('repeating a request with a lost answer', () => {
  it.each([
    ['moved the record', () => hb.port.patchEntity({ id: 'clips', parentId: 'shelf-c' })],
    ['put something into it', async () => hb.addItem('drill', 'Дрель', 'clips')],
  ])('does not delete the source when a person has %s', async (_, change) => {
    hb.addLocation('shelf-c', 'Полка 03')
    hb.addItem('clips', 'Крокодилы', 'shelf-a', { quantity: 50 })
    hb.addItem('clips-b', 'Крокодилы', 'shelf-b', { quantity: 25 })
    failOnce('deleteEntity', 'before')
    await service.execute(input({ itemId: 'clips', quantity: 50, expectedQuantity: 50, mergeIntoId: 'clips-b' }), ACTOR)
    await change()
    expect(await service.resumePending()).toMatchObject([{ status: 'needs_attention' }])
    expect(hb.get('clips')!.quantity).toBe(50)
  })

  it.each([
    ['moved the target record to another shelf', 'before', { parent: { id: 'shelf-c', name: 'Полка 03' } }, 'needs_attention', 25],
    ['archived the target record', 'before', { archived: true }, 'needs_attention', 25],
    ['moved the target record after the quantity was added', 'after', { parent: { id: 'shelf-c', name: 'Полка 03' } }, 'done', 45],
  ] as const)('when a person has %s', async (_, when, change, status, quantity) => {
    hb.addItem('clips', 'Крокодилы', 'shelf-a', { quantity: 50 })
    hb.addItem('clips-b', 'Крокодилы', 'shelf-b', { quantity: 25 })
    failOnce('patchEntity', when)
    await service.execute(input({ itemId: 'clips', quantity: 20, expectedQuantity: 50, mergeIntoId: 'clips-b' }), ACTOR)
    Object.assign(hb.get('clips-b')!, change)
    expect(await service.resumePending()).toMatchObject([{ status }])
    expect(hb.get('clips-b')!.quantity).toBe(quantity)
  })

  const router = () => input({ itemId: 'router', expectedQuantity: 1 })

  it('does not say that nothing changed when a refusal follows a 500', async () => {
    const answers = [500, 400]
    hb.setFault((method, _args, when) => {
      if (method === 'patchEntity' && when === 'before') throw new HomeboxError(answers.shift()!, 'refused')
    })
    expect(await service.execute(router(), ACTOR)).toMatchObject({ status: 'needs_attention' })
  })

  it('does not take a new record with another quantity for the finished one', async () => {
    failOnce('patchEntity', 'before')
    await service.execute(input(), ACTOR)
    // A person has put the copy on the target shelf, still with the quantity of the source.
    const copy = hb.items().find(i => i.name.startsWith('[hbt:'))!
    await hb.port.patchEntity({ id: copy.id, parentId: 'shelf-b' })
    expect(await service.resumePending()).toMatchObject([{ status: 'needs_attention' }])
    expect(hb.get('switches')!.quantity).toBe(3)
  })

  it('does not take the record from where a person has put it since', async () => {
    hb.addLocation('shelf-c', 'Полка 03')
    failOnce('patchEntity', 'after')
    await service.execute(router(), ACTOR)
    await hb.port.patchEntity({ id: 'router', parentId: 'shelf-c' })
    expect(await service.resumePending()).toMatchObject([{ status: 'needs_attention', message: expect.stringContaining('Полка 03') }])
    expect(hb.get('router')!.parent!.id).toBe('shelf-c')
  })

  it('does not take the new record of a split from where a person has put it since', async () => {
    hb.addLocation('shelf-c', 'Полка 03')
    failOnce('patchEntity', 'after')
    await service.execute(input(), ACTOR)
    const copy = hb.items().find(i => i.name.startsWith('[hbt:'))!
    await hb.port.patchEntity({ id: copy.id, parentId: 'shelf-c' })
    expect(await service.resumePending()).toMatchObject([{ status: 'needs_attention' }])
    expect(hb.get(copy.id)!.parent!.id).toBe('shelf-c')
  })

  it('recognises a move that was applied, and repeats one that was not', async () => {
    for (const when of ['after', 'before'] as const) {
      await hb.port.patchEntity({ id: 'router', parentId: 'shelf-a' })
      failOnce('patchEntity', when)
      expect((await service.execute(router(), ACTOR)).status).toBe('pending')
      expect(await service.resumePending()).toMatchObject([{ status: 'done' }])
      expect(hb.get('router')!.parent!.id).toBe('shelf-b')
    }
  })

  it.each([401, 403])('waits for the key after a %i instead of saying that nothing changed', async (status) => {
    failOnce('patchEntity', 'after')
    const request = router()
    await service.execute(request, ACTOR)
    hb.setFault(() => {
      throw new HomeboxError(status, 'refused')
    })
    expect(await service.resumePending()).toMatchObject([{ status: 'pending', message: expect.stringContaining('ключ') }])
    hb.setFault(null)
    expect(await service.resumePending()).toMatchObject([{ status: 'done' }])
  })

  it('asks a person after another refusal once the outcome was unknown', async () => {
    failOnce('patchEntity', 'before')
    await service.execute(router(), ACTOR)
    failOnce('patchEntity', 'before', 400)
    expect(await service.resumePending()).toMatchObject([{ status: 'needs_attention' }])
  })

  it('asks a person after five 500 answers in a row, but not after any number of outages', async () => {
    // The pauses between the tries inside one attempt do not matter here.
    vi.stubGlobal('setTimeout', (fn: () => void) => setImmediate(fn))
    const down = (status: number) => hb.setFault((method) => {
      if (method === 'patchEntity') throw new HomeboxError(status, 'down')
    })
    down(500)
    await service.execute(router(), ACTOR)
    const resume = async () => (await service.resumePending())[0]!.status
    for (let i = 0; i < 4; i++) expect(await resume()).toBe('pending')
    down(503)
    for (let i = 0; i < 10; i++) expect(await resume()).toBe('pending')
    down(500)
    for (let i = 0; i < 4; i++) expect(await resume()).toBe('pending')
    expect(await resume()).toBe('needs_attention')
  })

  it('goes through a momentary 500, as when two requests to Homebox coincide', async () => {
    for (const [method, when] of [['patchEntity', 'before'], ['renameEntity', 'after']] as const) {
      failOnce(method, when, 500)
      expect((await service.execute(input({ expectedQuantity: hb.get('switches')!.quantity }), ACTOR)).status).toBe('done')
    }
    expect(total('D-Link DGS-1005C')).toBe(3)
  })
})

describe('a copy with a lost answer', () => {
  it('is not made twice when Homebox runs the first request late', async () => {
    const late: unknown[][] = []
    hb.setFault((method, args, when) => {
      if (method !== 'duplicateEntity' || when !== 'before' || late.length) return
      late.push(args)
      throw new HomeboxError(0, 'timeout')
    })
    hb.get('switches')!.quantity = 5
    await service.execute(input({ expectedQuantity: 5, quantity: 3 }), ACTOR)
    clock += 60_000
    expect(await service.resumePending()).toMatchObject([{ status: 'pending' }])
    await hb.port.duplicateEntity(...late[0] as Parameters<typeof hb.port.duplicateEntity>)
    clock += 30_000
    await service.resumePending()
    expect(total('D-Link DGS-1005C')).toBe(5)
    expect(hb.items().map(i => i.name)).not.toContainEqual(expect.stringContaining('[hbt:'))
  })

  it('is asked for again at once after a 500: that request is over', async () => {
    failOnce('duplicateEntity', 'before', 500)
    expect((await service.execute(input(), ACTOR)).status).toBe('done')
    expect(total('D-Link DGS-1005C')).toBe(3)
  })

  it('that was made despite a 500 is found, not made again', async () => {
    failOnce('duplicateEntity', 'after', 500)
    expect((await service.execute(input(), ACTOR)).status).toBe('done')
    expect(hb.items()).toHaveLength(3)
  })

  it('is waited for again after every new request', async () => {
    let requests = 0
    hb.setFault((method, _args, when) => {
      if (method !== 'duplicateEntity' || when !== 'before') return
      requests++
      throw new HomeboxError(0, 'timeout')
    })
    await service.execute(input(), ACTOR)
    clock += 120_000
    await service.resumePending()
    clock += 60_000
    await service.resumePending()
    expect(requests).toBe(2)
  })

  it('goes to a person when several are found, or when it was archived', async () => {
    failOnce('duplicateEntity', 'after')
    const several = input()
    await service.execute(several, ACTOR)
    hb.addItem('second', `${copyMarker(several.opId)}D-Link DGS-1005C`, 'shelf-a', { quantity: 3 })
    expect(await service.resumePending()).toMatchObject([{ status: 'needs_attention', message: expect.stringContaining('несколько копий') }])

    failOnce('duplicateEntity', 'after')
    const archived = input()
    await service.execute(archived, ACTOR)
    const count = hb.items().length
    hb.items().find(i => i.name.startsWith(copyMarker(archived.opId)))!.archived = true
    clock += 600_000
    expect(await service.resumePending()).toMatchObject([{ status: 'needs_attention', message: expect.stringContaining('архив') }])
    expect(hb.items()).toHaveLength(count)
  })

  it('from an old journal without the time of the request waits from the first look', async () => {
    failOnce('duplicateEntity', 'before')
    const request = input()
    await service.execute(request, ACTOR)
    const { steps: _steps, actor: _actor, ...old } = journal.get(request.opId)!
    journal.update({ ...old, steps: { copy: { status: 'sent' } } })
    clock += 86_400_000
    service = restart()
    expect(await service.resumePending()).toMatchObject([{ status: 'pending' }])
    clock += 119_000
    expect(await service.resumePending()).toMatchObject([{ status: 'pending' }])
    clock += 1_000
    expect(await service.resumePending()).toMatchObject([{ status: 'done', actor: null }])
    expect(total('D-Link DGS-1005C')).toBe(3)
  })

  it('is made one at a time: Homebox mixes up simultaneous copies', async () => {
    for (let i = 0; i < 8; i++) hb.addItem(`ties-${i}`, `Стяжки ${i}`, 'shelf-a', { quantity: 10 })
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      service.execute(input({ itemId: `ties-${i}`, expectedQuantity: 10 }), ACTOR)))
    expect(results.map(r => r.status)).toEqual(Array.from({ length: 8 }, () => 'done'))
  })
})

describe('a record of an unfinished operation', () => {
  it('refuses a new move until the first one is finished', async () => {
    hb.addItem('switches-b', 'D-Link DGS-1005C', 'shelf-b', { quantity: 12, manufacturer: 'D-Link', modelNumber: 'DGS-1005C' })
    failOnce('patchEntity', 'after')
    await service.execute(input({ mergeIntoId: 'switches-b' }), ACTOR)
    const { opId: _op, mergeIntoId: _merge, ...preview } = input()
    await expect(service.preview(preview)).rejects.toMatchObject({ code: 'BUSY' })
    await expect(service.execute(input({ mergeIntoId: 'switches-b' }), ACTOR)).rejects.toMatchObject({ code: 'BUSY' })
    // The merge target is taken too.
    await expect(service.execute(input({ itemId: 'switches-b', targetLocationId: 'shelf-a', expectedLocationId: 'shelf-b', quantity: 13, expectedQuantity: 13 }), ACTOR))
      .rejects.toMatchObject({ code: 'BUSY' })
    await service.resumePending()
    expect(total('D-Link DGS-1005C')).toBe(15)
    expect((await service.execute(input({ expectedQuantity: 2, mergeIntoId: 'switches-b' }), ACTOR)).status).toBe('done')
  })

  it('refuses to add to it from another record', async () => {
    const same = { manufacturer: 'D-Link', modelNumber: 'DGS-1005C' }
    hb.addItem('switches-b', 'D-Link DGS-1005C', 'shelf-b', { quantity: 12, ...same })
    failOnce('patchEntity', 'before')
    await service.execute(input({ itemId: 'switches-b', targetLocationId: 'wh1', expectedLocationId: 'shelf-b', quantity: 12, expectedQuantity: 12 }), ACTOR)
    await expect(service.execute(input({ mergeIntoId: 'switches-b' }), ACTOR)).rejects.toMatchObject({ code: 'BUSY' })
    expect(hb.get('switches-b')!.quantity).toBe(12)
  })

  it('refuses to move the new record of a split until it is finished', async () => {
    failOnce('renameEntity', 'after')
    await service.execute(input({ quantity: 2 }), ACTOR)
    const copy = hb.items().find(i => i.id.startsWith('copy-'))!
    expect(copy.name).toBe('D-Link DGS-1005C')
    await expect(service.execute(input({ itemId: copy.id, targetLocationId: 'shelf-a', expectedLocationId: 'shelf-b', expectedQuantity: 2 }), ACTOR))
      .rejects.toMatchObject({ code: 'BUSY' })
  })

  it('does not offer to add to a half-made copy', async () => {
    hb.addItem('half', `${copyMarker('0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a')}D-Link DGS-1005C`, 'shelf-b', { quantity: 3, manufacturer: 'D-Link', modelNumber: 'DGS-1005C' })
    const { opId: _op, mergeIntoId: _merge, ...preview } = input()
    expect(await service.preview(preview)).toMatchObject({ kind: 'split', mergeCandidates: [], suggestedMergeIntoId: null })
  })

  it('refuses to move a half-made copy', async () => {
    failOnce('duplicateEntity', 'after')
    await service.execute(input(), ACTOR)
    const copy = hb.items().find(i => i.name.startsWith('[hbt:'))
    // The operation id in a real marker is a UUID.
    copy!.name = `${copyMarker('0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a')}D-Link DGS-1005C`
    await expect(service.execute(input({ itemId: copy!.id }), ACTOR)).rejects.toMatchObject({ code: 'BUSY' })
  })

  it('goes to a person when old versions left several unfinished operations on it', async () => {
    failOnce('duplicateEntity', 'before')
    const first = input()
    await service.execute(first, ACTOR)
    failOnce('patchEntity', 'before')
    await service.execute(input({ itemId: 'router', expectedQuantity: 1 }), ACTOR)
    journal.insert({ ...journal.get(first.opId)!, opId: 'op-second' })
    clock += 600_000
    hb.setFault(null)

    service = restart()
    expect(await service.getResult(first.opId)).toMatchObject({ status: 'needs_attention', message: expect.stringContaining('Несколько незавершённых') })
    expect((await service.getResult('op-second'))!.status).toBe('needs_attention')
    // The unrelated one is finished as usual.
    expect(await service.resumePending()).toMatchObject([{ status: 'done', source: { id: 'router' } }])
    expect(total('D-Link DGS-1005C')).toBe(3)
  })
})

describe('a question about an operation that is still being accepted', () => {
  /** Homebox does not answer until `release` is called. */
  function slowHomebox() {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    service = createTransferService({
      homebox: { ...hb.port, getEntity: async (id) => {
        await held
        return hb.port.getEntity(id)
      } },
      journal,
      now: () => new Date(clock),
    })
    return release
  }

  it('waits for the end instead of saying that there is no such operation', async () => {
    const release = slowHomebox()
    const request = input()
    const done = service.execute(request, ACTOR)
    const answer = service.getResult(request.opId)
    release()
    expect(await answer).toMatchObject({ opId: request.opId, status: 'done' })
    await done

    const refused = input({ expectedQuantity: 99 })
    const refusal = expect(service.execute(refused, ACTOR)).rejects.toMatchObject({ code: 'STALE' })
    expect(await service.getResult(refused.opId)).toBeNull()
    await refusal
  })

  it('does not wait forever', async () => {
    vi.useFakeTimers()
    try {
      const release = slowHomebox()
      const request = input()
      const done = service.execute(request, ACTOR)
      const answer = expect(service.getResult(request.opId)).rejects.toMatchObject({ code: 'BUSY' })
      await vi.advanceTimersByTimeAsync(10_000)
      await answer
      vi.useRealTimers()
      release()
      await done
      expect(await service.getResult(request.opId)).toMatchObject({ status: 'done' })
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('the UID of a new record', () => {
  const uidCheck = (check: (when: 'before' | 'after') => void) => hb.setFault((method, _args, when) => {
    if (method === 'getByAssetId') check(when)
  })

  it('that another record has too is reported, though the move is done', async () => {
    // Someone creates a record in Homebox at the same moment, and it gets the UID of the copy.
    uidCheck((when) => {
      if (when === 'before') hb.addItem('stranger', 'Чужая запись', 'shelf-a', { assetId: hb.items().find(i => i.id.startsWith('copy-'))!.assetId })
    })
    const request = input()
    const result = await service.execute(request, ACTOR)
    expect(result).toMatchObject({ status: 'done', message: expect.stringMatching(/^UID 000-\d{3} есть и у другой записи/) })
    expect(service.listJournal({ from: '2000', to: '2100' })[0]).toMatchObject({ status: 'done', message: result.message })
    expect(await service.execute(request, ACTOR)).toEqual(result)
  })

  it.each([0, 400, 401, 403, 404, 422, 429, 500, 502])('that cannot be checked (%i) leaves the move done and is not asked for again', async (status) => {
    let asked = 0
    const request = input()
    uidCheck(() => {
      asked++
      // By now the move is already in the journal as done.
      expect(journal.get(request.opId)).toMatchObject({ status: 'done', result: { status: 'done', target: { quantity: 1 } } })
      throw new HomeboxError(status, 'injected failure')
    })
    const result = await service.execute(request, ACTOR)
    expect(result).toMatchObject({ status: 'done', target: { quantity: 1 }, message: 'UID не удалось проверить, сверьте его до печати этикетки.' })
    expect(await service.resumePending()).toEqual([])
    expect(await service.execute(request, ACTOR)).toEqual(result)
    expect(asked).toBe(1)
    // The record is free for the next move.
    expect((await service.execute(input({ expectedQuantity: 2 }), ACTOR)).status).toBe('done')
  })
})

describe('an archived shelf', () => {
  it('is refused as a target, but an accepted move there is finished', async () => {
    failOnce('patchEntity', 'before')
    const accepted = input({ itemId: 'router', expectedQuantity: 1 })
    expect((await service.execute(accepted, ACTOR)).status).toBe('pending')
    hb.get('shelf-b')!.archived = true

    const { opId: _, mergeIntoId: __, ...preview } = input()
    await expect(service.preview(preview)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(service.execute(input(), ACTOR)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(hb.get('switches')).toMatchObject({ quantity: 3, parent: { id: 'shelf-a' } })
    expect(await service.resumePending()).toMatchObject([{ opId: accepted.opId, status: 'done' }])
  })
})

describe('names too long for a copy', () => {
  const name = 'я'.repeat(107)
  beforeEach(() => hb.addItem('long', name, 'shelf-a', { quantity: 3 }))

  it('are refused before anything is written, a whole move is not', async () => {
    const { opId: _op, mergeIntoId: _merge, ...preview } = input({ itemId: 'long' })
    await expect(service.preview(preview)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('слишком длинное') })
    await expect(service.execute(input({ itemId: 'long' }), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION' })
    expect((await service.execute(input({ itemId: 'long', quantity: 3 }), ACTOR)).status).toBe('done')
    hb.addItem('fits', 'я'.repeat(106), 'shelf-a', { quantity: 3 })
    expect((await service.execute(input({ itemId: 'fits' }), ACTOR)).status).toBe('done')
  })

  it('end an operation that an old version left waiting forever', async () => {
    hb.get('long')!.name = 'коротко'
    failOnce('duplicateEntity', 'before')
    const request = input({ itemId: 'long' })
    await service.execute(request, ACTOR)
    const record = journal.get(request.opId)!
    journal.update({ ...record, context: { ...record.context, itemName: name }, steps: { copy: { status: 'sent' } } })
    hb.get('long')!.name = name
    expect(await service.resumePending()).toMatchObject([{ status: 'failed', message: expect.stringContaining('Данные не изменены') }])
    expect(hb.get('long')!.quantity).toBe(3)
  })
})

describe('access to a record or an operation', () => {
  it('does not give one employee the result of another', async () => {
    const request = input()
    await service.execute(request, ACTOR)
    await expect(service.execute(request, { id: 'user-2', name: 'Анна' })).rejects.toMatchObject({ code: 'OP_CONFLICT' })
  })

  it('treats an archived record as missing', async () => {
    hb.addItem('switches-b', 'D-Link DGS-1005C', 'shelf-b', { quantity: 2, manufacturer: 'D-Link', modelNumber: 'DGS-1005C', archived: true })
    await expect(service.execute(input({ mergeIntoId: 'switches-b' }), ACTOR)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    hb.get('switches')!.archived = true
    const { opId: _op, mergeIntoId: _merge, ...preview } = input()
    await expect(service.preview(preview)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(service.execute(input(), ACTOR)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('journal entries', () => {
  it('record who moved what, from where, to where and how it ended', async () => {
    hb.addItem('clips', 'Крокодилы', 'shelf-a', { quantity: 50 })
    hb.addItem('clips-b', 'Крокодилы', 'shelf-b', { quantity: 10 })
    const whole = await service.execute(input({ itemId: 'router', quantity: 1, expectedQuantity: 1 }), ACTOR)
    const split = await service.execute(input(), { id: 'user-2', name: 'Анна' })
    const merge = await service.execute(input({ itemId: 'clips', quantity: 50, expectedQuantity: 50, mergeIntoId: 'clips-b' }), ACTOR)
    expect([whole.actor, split.actor]).toEqual([ACTOR, { id: 'user-2', name: 'Анна' }])
    expect(whole.createdAt).toMatch(/^\d{4}-/)

    const entries = service.listJournal({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' })
    expect(entries.map(e => [e.kind, e.quantity, e.item.name, e.actor?.name, e.status])).toEqual([
      ['merge', 50, 'Крокодилы', 'Тест', 'done'],
      ['split', 1, 'D-Link DGS-1005C', 'Анна', 'done'],
      ['whole', 1, 'TP-Link ER605', 'Тест', 'done'],
    ])
    const [m, sp, w] = entries
    expect(m).toMatchObject({ sourceRemoved: true, target: { id: 'clips-b', quantity: 60 } })
    expect(sp!.from.map(p => p.name)).toEqual(['Склад 1', 'Полка 01'])
    expect(sp!.to.map(p => p.name)).toEqual(['Склад 2', 'Полка 01'])
    expect(sp!.target).toMatchObject({ quantity: 1, assetId: expect.any(String) })
    expect(w).toMatchObject({ item: { id: 'router' }, target: { id: 'router' }, sourceRemoved: false })
    expect(merge.target?.id).toBe('clips-b')
  })

  it('filters by every word of the query over name, UID and place names', async () => {
    await service.execute(input({ itemId: 'router', quantity: 1, expectedQuantity: 1 }), ACTOR)
    await service.execute(input(), ACTOR)
    const search = (q: string) => service.listJournal({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', q }).map(e => e.item.name)
    expect(search('tp-link')).toEqual(['TP-Link ER605'])
    expect(search('СКЛАД 2   dgs')).toEqual(['D-Link DGS-1005C'])
    expect(search(hb.get('router')!.assetId)).toEqual(['TP-Link ER605'])
    expect(search('склад 3')).toEqual([])
    expect(search('  ')).toHaveLength(2)
  })

  it('keeps everything when retention is 0 and counts what it purged', async () => {
    let now = new Date('2020-01-01T00:00:00Z')
    service = createTransferService({ homebox: hb.port, journal, now: () => now })
    await service.execute(input({ itemId: 'router', quantity: 1, expectedQuantity: 1 }), ACTOR)
    now = new Date('2030-01-01T00:00:00Z')
    expect(service.purgeJournal(0)).toBe(0)
    expect(service.purgeJournal(5)).toBe(1)
  })

  it('shows records made before sign-in without an author', async () => {
    await service.execute(input({ itemId: 'router', quantity: 1, expectedQuantity: 1, opId: 'legacy' }), ACTOR)
    const stored = journal.get('legacy')!
    const { actor: _actor, createdAt: _at, ...oldResult } = stored.result!
    journal.update({ ...stored, actor: undefined, result: oldResult as typeof stored.result })
    expect(await service.getResult('legacy')).toMatchObject({ actor: null, createdAt: stored.createdAt, status: 'done' })
    expect(service.listJournal({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' })[0]!.actor).toBeNull()
    expect(await service.getResult('missing')).toBeNull()
  })
})

