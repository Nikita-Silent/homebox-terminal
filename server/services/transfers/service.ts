import type { HbEntity } from '../../homebox/types'
import type {
  Actor,
  JournalEntry,
  JournalFilter,
  LocationRef,
  TransferInput,
  TransferKind,
  TransferPreview,
  TransferPreviewInput,
  TransferResult,
  Via,
} from '../../../shared/types/terminal'
import type {
  HomeboxPort,
  StepName,
  StepState,
  TransferContext,
  TransferJournal,
  TransferPlan,
  TransferRecord,
} from './types'
import type { KeyedMutex } from './mutex'
import { HomeboxError } from '../../homebox/client'
import { toItemDetail, toItemSummary, toLocationRef } from '../../homebox/mappers'
import { createKeyedMutex } from './mutex'
import { stepsFor, TransferError } from './types'

/** Checks before a move only read, and a cart shares these reads between its lines. A move itself always reads anew. */
type Reads = Pick<HomeboxPort, 'getEntity' | 'listItems' | 'getPath'>

export interface TransferServiceDeps {
  homebox: HomeboxPort
  journal: TransferJournal
  withLocks?: KeyedMutex
  now?: () => Date
}

export type TransferService = ReturnType<typeof createTransferService>

/** Name prefix of a copy created by a split until the saga finishes; lets an interrupted copy be found again. */
export function copyMarker(opId: string) {
  return `[hbt:${opId}] `
}

/** A record that an unfinished split has created and not yet renamed. */
const MARKED = /^\[hbt:[\da-f-]{36}\] /i

/** Homebox keeps 255 bytes of a name, and the copy is created with the marker in front of it. */
const MAX_COPY_NAME_BYTES = 212
const fitsCopy = (name: string) => Buffer.byteLength(name) <= MAX_COPY_NAME_BYTES

/** A copy whose answer was lost may still be on its way: it is not created again before this. */
const COPY_WAIT_MS = 120_000
/** Homebox answers 500 («database is locked») when requests coincide; a moment later the step goes through. */
const STEP_TRIES = 5
const MAX_SERVER_ERRORS = 5
const UID_UNCHECKED = 'UID не удалось проверить, сверьте его до печати этикетки.'
/** Measured on Homebox 0.27.1: about 8 ms per read up to six at once, 48 ms at thirty. */
const READS_AT_ONCE = 6
/** How long a question about an operation waits for its request to be accepted or refused. */
const RESULT_WAIT_MS = 10_000

/**
 * Records with quantity 1 are individually tracked units with their own history and are never
 * merged, neither as source nor as target. Only quantity-tracked records (> 1) are combined. A fractional quantity,
 * which Homebox allows, is only moved as a whole.
 */
export function isQuantityTracked(entity: { quantity: number }) {
  return entity.quantity > 1 && Number.isInteger(entity.quantity)
}

/** Same product for merging: manufacturer + model when the model is set, otherwise the exact name. */
export function isSameProduct(a: HbEntity, b: HbEntity) {
  const norm = (value: string | undefined) => (value ?? '').trim().toLocaleLowerCase('ru')
  if (norm(a.modelNumber)) {
    return norm(a.modelNumber) === norm(b.modelNumber) && norm(a.manufacturer) === norm(b.manufacturer)
  }
  return !norm(b.modelNumber) && a.name.trim() === b.name.trim()
}

function normalize(text: string) {
  return text.toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/\s+/g, ' ').trim()
}

/** Raised inside the saga when it cannot safely decide how to continue. */
class NeedsAttention extends Error {}

/** Raised when it turns out that nothing was changed and nothing can be. */
class Impossible extends Error {}

function isTransient(error: unknown) {
  return error instanceof HomeboxError && (error.status === 0 || error.status === 429 || error.status >= 500)
}

function isServerError(error: unknown) {
  return error instanceof HomeboxError && error.status === 500
}

function sameRequest(a: TransferInput, b: TransferInput) {
  return a.itemId === b.itemId
    && a.targetLocationId === b.targetLocationId
    && a.quantity === b.quantity
    && a.expectedQuantity === b.expectedQuantity
    && a.expectedLocationId === b.expectedLocationId
    && a.mergeIntoId === b.mergeIntoId
}

function lockKeys(input: TransferInput) {
  return input.mergeIntoId ? [input.itemId, input.mergeIntoId] : [input.itemId]
}

/** Every record an operation changes. */
function touches(record: TransferRecord) {
  return record.copyId ? [...lockKeys(record.input), record.copyId] : lockKeys(record.input)
}

export function createTransferService(deps: TransferServiceDeps) {
  const { homebox, journal } = deps
  const withLocks = deps.withLocks ?? createKeyedMutex()
  const now = () => (deps.now?.() ?? new Date()).toISOString()

  async function loadEntity(id: string, notFoundMessage: string, from: Reads = homebox) {
    try {
      return await from.getEntity(id)
    }
    catch (error) {
      if (error instanceof HomeboxError && error.isNotFound) throw new TransferError('NOT_FOUND', notFoundMessage)
      throw error
    }
  }

  async function loadItem(id: string, from?: Reads) {
    const item = await loadEntity(id, 'Оборудование не найдено в Homebox', from)
    if (item.entityType.isLocation) throw new TransferError('VALIDATION', 'Это локация, а не оборудование')
    refuseUnavailable(item)
    return item
  }

  function refuseUnavailable(item: HbEntity) {
    if (item.archived) throw new TransferError('NOT_FOUND', `«${item.name}» в архиве Homebox`)
    if (MARKED.test(item.name)) throw busy()
  }

  function busy() {
    return new TransferError('BUSY', 'Предыдущее перемещение этой записи ещё не закончено. Подождите и повторите; если долго — позовите администратора.')
  }

  /** An unfinished operation still has to change its records: a new one on top would spoil the count. */
  function refuseBusy(ids: string[]) {
    if (journal.listByStatus('pending').some(record => touches(record).some(id => ids.includes(id)))) throw busy()
  }

  /** `children` holds only locations; Items inside an Item are found by their parent in the full list. */
  async function hasContents(entity: HbEntity, from: Reads = homebox) {
    if (entity.children?.length) return true
    const list = await from.listItems({ includeArchived: true })
    return (list.items ?? []).some(item => item.parent?.id === entity.id)
  }

  async function loadLocation(id: string, from?: Reads) {
    const location = await loadEntity(id, 'Локация не найдена в Homebox', from)
    if (!location.entityType.isLocation) throw new TransferError('VALIDATION', 'Выбранное место не является локацией')
    if (location.archived) throw new TransferError('NOT_FOUND', `«${location.name}» в архиве Homebox`)
    return location
  }

  async function findMergeCandidates(source: HbEntity, targetId: string, from: Reads = homebox) {
    // No `q` filter: Homebox search ignores Cyrillic. A shelf holds few Items, list them all.
    const list = await from.listItems({ parentIds: [targetId], pageSize: 1000 })
    const hasModel = Boolean(source.modelNumber.trim())
    const ids = (list.items ?? [])
      .filter(item => item.id !== source.id && item.parent?.id === targetId && !item.archived && !item.entityType.isLocation)
      .filter(item => !MARKED.test(item.name))
      .filter(isQuantityTracked)
      // Summaries carry no model number; without a model the exact name decides, so skip the extra reads.
      .filter(item => hasModel || item.name.trim() === source.name.trim())
      .map(item => item.id)
      .slice(0, 100)
    const full = await Promise.all(ids.map(id => from.getEntity(id)))
    return full.filter(candidate => isQuantityTracked(candidate) && isSameProduct(source, candidate))
  }

  /**
   * Checks that apply to both preview and execution. Returns whether the whole Item moves and
   * whether it may be merged: only a quantity-tracked record that is not a container.
   */
  async function validate(input: TransferPreviewInput, source: HbEntity, target: HbEntity, from?: Reads) {
    if (input.quantity < 0 || (!Number.isInteger(input.quantity) && input.quantity !== input.expectedQuantity)) {
      throw new TransferError('VALIDATION', 'Количество должно быть целым положительным числом')
    }
    if (source.quantity !== input.expectedQuantity) {
      throw new TransferError('STALE', `Количество изменилось: в Homebox сейчас ${source.quantity} шт. Обновите карточку.`)
    }
    if ((source.parent?.id ?? null) !== input.expectedLocationId) {
      throw new TransferError('STALE', 'Оборудование уже перемещено в другую локацию. Обновите карточку.')
    }
    if (target.id === source.id) {
      throw new TransferError('VALIDATION', 'Нельзя переместить оборудование само в себя')
    }
    if (target.id === source.parent?.id) {
      throw new TransferError('VALIDATION', 'Оборудование уже находится в этой локации')
    }

    const whole = input.quantity === source.quantity
    const quantityTracked = isQuantityTracked(source)
    if (whole) return { whole, canMerge: quantityTracked && !await hasContents(source, from) }

    if (input.quantity < 1) {
      throw new TransferError('VALIDATION', 'Количество должно быть не меньше 1')
    }
    if (input.quantity > source.quantity) {
      throw new TransferError('VALIDATION', `Нельзя переместить больше, чем есть: ${source.quantity} шт.`)
    }
    if (!Number.isInteger(source.quantity)) {
      throw new TransferError('VALIDATION', 'В Homebox указано дробное количество; такое оборудование можно переместить только целиком')
    }
    if (await hasContents(source, from)) {
      throw new TransferError('VALIDATION', 'Внутри оборудования есть другие предметы; его можно переместить только целиком')
    }
    return { whole, canMerge: quantityTracked }
  }

  /** A split creates a copy, and Homebox refuses one with a longer name. */
  function refuseLongName(source: HbEntity) {
    if (fitsCopy(source.name)) return
    throw new TransferError('VALIDATION', `Название слишком длинное, чтобы создать новую запись (больше ${MAX_COPY_NAME_BYTES} байт, это 106 русских букв). Сократите его в Homebox или переместите всё количество.`)
  }

  async function locationPath(location: HbEntity, from: Reads = homebox): Promise<LocationRef[]> {
    const path = await from.getPath(location.id)
    return path.map(p => ({ id: p.id, name: p.name }))
  }

  /** `mergeWhole: false` — the whole quantity is not offered to be merged: that would delete the source record. */
  async function preview(input: TransferPreviewInput, { mergeWhole = true, from = homebox as Reads } = {}): Promise<TransferPreview> {
    refuseBusy([input.itemId])
    const [source, target] = await Promise.all([loadItem(input.itemId, from), loadLocation(input.targetLocationId, from)])
    const { whole, canMerge } = await validate(input, source, target, from)
    const candidates = canMerge && (mergeWhole || !whole) ? await findMergeCandidates(source, target.id, from) : []
    if (!whole && !candidates.length) refuseLongName(source)
    const suggestedMergeIntoId = candidates.length === 1 ? candidates[0]!.id : null
    // The path of the place, not of the item: lines of a cart often come from one shelf.
    const [itemPath, targetPath] = await Promise.all([source.parent ? from.getPath(source.parent.id) : [], locationPath(target, from)])

    const kind: TransferKind = suggestedMergeIntoId ? 'merge' : whole ? 'whole' : 'split'
    return {
      kind,
      item: toItemDetail(source, itemPath),
      target: { id: target.id, name: target.name, path: targetPath },
      quantity: input.quantity,
      mergeCandidates: candidates.map(toItemSummary),
      suggestedMergeIntoId,
    }
  }

  /**
   * Reads for one check of a cart: what its lines have in common (the shelf, its items, the full list) is asked once.
   * Homebox handles requests with a key one after another, and a burst of 30 takes it six times longer than the same 30 in small groups.
   */
  function sharedReads(): Reads {
    const lanes: Promise<unknown>[] = Array.from({ length: READS_AT_ONCE }, () => Promise.resolve())
    let turn = 0
    const once = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => {
      const answers = new Map<string, Promise<R>>()
      return (...args: A) => {
        const key = JSON.stringify(args)
        const known = answers.get(key)
        if (known) return known
        const lane = turn++ % READS_AT_ONCE
        const send = () => read(...args).catch(async (error) => {
          // One failure of a shared read would fail every line; a refusal (404, 401, 429) is an answer and stays.
          if (!(error instanceof HomeboxError) || (error.status !== 0 && error.status < 500)) throw error
          await new Promise(resolve => setTimeout(resolve, 100))
          return read(...args)
        })
        const answer = lanes[lane]!.then(send, send)
        lanes[lane] = answer
        answers.set(key, answer)
        return answer
      }
    }
    return { getEntity: once(homebox.getEntity), listItems: once(homebox.listItems), getPath: once(homebox.getPath) }
  }

  /** The check of a cart: a preview of every line, over the same reads. */
  function previewAll(inputs: TransferPreviewInput[]) {
    const from = sharedReads()
    return Promise.allSettled(inputs.map(input => preview(input, { from })))
  }

  async function plan(input: TransferInput): Promise<{ plan: TransferPlan, context: TransferContext }> {
    const [source, target] = await Promise.all([loadItem(input.itemId), loadLocation(input.targetLocationId)])
    const { whole, canMerge } = await validate(input, source, target)
    const base = { itemId: source.id, targetLocationId: target.id, quantity: input.quantity }
    const [itemPath, targetPath] = await Promise.all([homebox.getPath(source.id), locationPath(target)])
    const context: TransferContext = {
      itemName: source.name,
      itemAssetId: source.assetId,
      sourcePath: itemPath.filter(p => p.id !== source.id).map(p => ({ id: p.id, name: p.name })),
      targetPath,
      sourceQuantity: source.quantity,
      sourceLocation: toLocationRef(source.parent),
      targetLocation: { id: target.id, name: target.name },
      mergeIntoName: null,
      mergeIntoQuantity: null,
    }

    if (!input.mergeIntoId) {
      if (!whole) refuseLongName(source)
      return { plan: { kind: whole ? 'whole' : 'split', ...base }, context }
    }

    if (!canMerge) {
      throw new TransferError('VALIDATION', 'Поштучную запись (1 шт.), дробное количество и предмет с вложениями объединять нельзя')
    }
    const mergeInto = await loadEntity(input.mergeIntoId, 'Запись для объединения не найдена в Homebox')
    if (mergeInto.id === source.id || mergeInto.entityType.isLocation || mergeInto.parent?.id !== target.id) {
      throw new TransferError('STALE', 'Запись для объединения больше не находится в целевой локации. Повторите выбор.')
    }
    refuseUnavailable(mergeInto)
    if (!isSameProduct(source, mergeInto)) {
      throw new TransferError('VALIDATION', 'Запись для объединения — другой товар')
    }
    if (!isQuantityTracked(mergeInto)) {
      throw new TransferError('VALIDATION', 'В поштучную запись (1 шт.) и к дробному количеству добавлять нельзя')
    }
    context.mergeIntoName = mergeInto.name
    context.mergeIntoQuantity = mergeInto.quantity
    context.mergeIntoAssetId = mergeInto.assetId
    return { plan: { kind: 'merge', ...base, mergeIntoId: mergeInto.id, removeSource: whole }, context }
  }

  function save(record: TransferRecord) {
    record.updatedAt = now()
    journal.update(record)
  }

  function setStep(record: TransferRecord, step: StepName, state: StepState) {
    record.steps[step] = state
    save(record)
  }

  /**
   * Adds `delta` to an entity's quantity. Homebox only accepts absolute values and has no
   * compare-and-set, so the intended before/after pair is journaled before the write.
   */
  async function adjustQuantity(
    record: TransferRecord,
    step: StepName,
    entityId: string,
    delta: number,
    check?: (entity: HbEntity) => void,
  ) {
    const state = record.steps[step] ?? { status: 'pending' }
    const current = await homebox.getEntity(entityId)

    if (state.status === 'sent') {
      if (current.quantity === state.after) {
        setStep(record, step, { ...state, status: 'done' })
        return
      }
      if (current.quantity !== state.before) {
        throw new NeedsAttention(
          `Количество у «${current.name}» изменили во время операции: ожидалось ${state.before} или ${state.after}, `
          + `в Homebox ${current.quantity} шт.`,
        )
      }
    }
    // Also before a repeated request: meanwhile a person may have moved the record or archived it.
    check?.(current)
    if (state.status !== 'sent') {
      const after = current.quantity + delta
      if (after < 0) {
        throw new NeedsAttention(`У «${current.name}» осталось ${current.quantity} шт. — недостаточно для перемещения`)
      }
      setStep(record, step, { status: 'sent', before: current.quantity, after })
    }

    await homebox.patchEntity({ id: entityId, quantity: record.steps[step]!.after })
    setStep(record, step, { ...record.steps[step]!, status: 'done' })
  }

  /**
   * Final step of a whole-quantity merge: subtract the moved quantity and delete the record once
   * it is empty. If someone added stock meanwhile, the remainder stays instead of being deleted.
   */
  async function removeSource(record: TransferRecord) {
    const { plan, context } = record
    const state = record.steps.removeSource ?? { status: 'pending' }
    let current: HbEntity | null
    try {
      current = await homebox.getEntity(plan.itemId)
    }
    catch (error) {
      if (!(error instanceof HomeboxError && error.isNotFound)) throw error
      current = null
    }

    if (state.status === 'sent') {
      const applied = state.after === 0 ? current === null : current?.quantity === state.after
      if (applied) {
        setStep(record, 'removeSource', { ...state, status: 'done' })
        return
      }
      if (current?.quantity !== state.before) {
        throw new NeedsAttention(`Исходную запись «${context.itemName}» изменили во время операции. Проверьте её в Homebox.`)
      }
    }
    // Checked before a repeated request too: meanwhile a person may have moved the record or put something into it.
    if (!current) throw new NeedsAttention(`Исходную запись «${context.itemName}» удалили во время операции`)
    if (current.parent?.id !== context.sourceLocation?.id) {
      throw new NeedsAttention(`Исходную запись «${current.name}» переместили во время операции`)
    }
    if (await hasContents(current)) {
      throw new NeedsAttention(`В «${current.name}» появились вложенные предметы; запись не удалена`)
    }
    if (state.status !== 'sent') {
      const after = current.quantity - plan.quantity
      if (after < 0) {
        throw new NeedsAttention(`У «${current.name}» осталось ${current.quantity} шт. — недостаточно для перемещения`)
      }
      setStep(record, 'removeSource', { status: 'sent', before: current.quantity, after })
    }

    const { after } = record.steps.removeSource!
    if (after === 0) await homebox.deleteEntity(plan.itemId)
    else await homebox.patchEntity({ id: plan.itemId, quantity: after })
    setStep(record, 'removeSource', { ...record.steps.removeSource!, status: 'done' })
  }

  /**
   * Whether a move with a lost answer was applied. Still at the source — it has to be repeated;
   * anywhere else a person has moved the record since, and it must not be taken from there.
   */
  async function alreadyAtTarget(record: TransferRecord, entityId: string, quantity?: number) {
    const { plan, context } = record
    const current = await homebox.getEntity(entityId)
    const at = current.parent?.id ?? null
    if (at === plan.targetLocationId && (quantity === undefined || current.quantity === quantity)) return true
    if (at === (context.sourceLocation?.id ?? null)) return false
    throw new NeedsAttention(`«${context.itemName}» изменили во время операции: запись сейчас в «${current.parent?.name ?? 'без места'}», ${current.quantity} шт.`)
  }

  async function findCopy(record: TransferRecord) {
    const marker = copyMarker(record.opId)
    const list = await homebox.listItems({ q: `hbt:${record.opId}`, includeArchived: true, pageSize: 10 })
    return (list.items ?? []).filter(item => item.name.startsWith(marker))
  }

  /**
   * Homebox gives the same UID to records made at the same moment. Our copies are made one at a time,
   * but someone may create a record in Homebox itself. The move is over, so no failure here changes it.
   */
  async function uidNotice(assetId: string) {
    try {
      if ((await homebox.getByAssetId(assetId)).length < 2) return null
      return `UID ${assetId} есть и у другой записи. Исправьте его в Homebox, прежде чем печатать этикетку.`
    }
    catch {
      return UID_UNCHECKED
    }
  }

  async function runStep(record: TransferRecord, step: StepName) {
    const { plan } = record
    const state = record.steps[step] ?? { status: 'pending' }

    switch (step) {
      case 'move': {
        if (state.status === 'sent' && await alreadyAtTarget(record, plan.itemId)) {
          setStep(record, step, { status: 'done' })
          return
        }
        setStep(record, step, { status: 'sent' })
        await homebox.patchEntity({ id: plan.itemId, parentId: plan.targetLocationId })
        setStep(record, step, { status: 'done' })
        return
      }

      case 'copy': {
        if (state.status === 'sent' && !record.copyId) {
          const found = await findCopy(record)
          if (found.length > 1) throw new NeedsAttention('Найдено несколько копий, созданных этой операцией')
          if (found[0]?.archived) throw new NeedsAttention('Новую запись этой операции отправили в архив Homebox')
          if (found.length === 1) {
            record.copyId = found[0]!.id
            record.copyAssetId = found[0]!.assetId
            setStep(record, step, { status: 'done' })
            return
          }
          if (!fitsCopy(record.context.itemName)) {
            throw new Impossible('Название слишком длинное, чтобы создать новую запись. Данные не изменены.')
          }
          if (!state.answered) {
            // Not found is not yet «not created»: Homebox may still be working on the lost request.
            const sentAt = state.sentAt ?? now()
            if (!state.sentAt) setStep(record, step, { ...state, sentAt })
            if (Date.parse(now()) - Date.parse(sentAt) < COPY_WAIT_MS) {
              throw new HomeboxError(0, 'the outcome of the copy request is not known yet')
            }
          }
        }
        let copy: HbEntity
        try {
          // One at a time: Homebox gives simultaneous copies the same UID.
          copy = await withLocks(['create'], () => {
            setStep(record, step, { status: 'sent', sentAt: now() })
            return homebox.duplicateEntity(plan.itemId, {
              copyAttachments: true,
              copyCustomFields: true,
              copyMaintenance: true,
              copyPrefix: copyMarker(record.opId),
            })
          })
        }
        catch (error) {
          if (isServerError(error)) setStep(record, step, { ...record.steps[step]!, answered: true })
          throw error
        }
        record.copyId = copy.id
        record.copyAssetId = copy.assetId
        setStep(record, step, { status: 'done' })
        return
      }

      case 'placeCopy': {
        if (state.status === 'sent' && await alreadyAtTarget(record, record.copyId!, plan.quantity)) {
          setStep(record, step, { status: 'done' })
          return
        }
        setStep(record, step, { status: 'sent' })
        await homebox.patchEntity({ id: record.copyId!, parentId: plan.targetLocationId, quantity: plan.quantity })
        setStep(record, step, { status: 'done' })
        return
      }

      case 'incrementTarget': {
        if (plan.kind !== 'merge') return
        await adjustQuantity(record, step, plan.mergeIntoId, plan.quantity, (target) => {
          if (target.parent?.id !== plan.targetLocationId) {
            throw new NeedsAttention(`«${target.name}» больше не находится в целевой локации`)
          }
          if (target.archived) throw new NeedsAttention(`«${target.name}» отправили в архив Homebox`)
        })
        return
      }

      case 'decrementSource': {
        await adjustQuantity(record, step, plan.itemId, -plan.quantity)
        return
      }

      case 'removeSource': {
        await removeSource(record)
        return
      }

      case 'renameCopy': {
        const marker = copyMarker(record.opId)
        const copy = await homebox.getEntity(record.copyId!)
        if (copy.name.startsWith(marker)) {
          setStep(record, step, { status: 'sent' })
          await homebox.renameEntity(copy.id, copy.name.slice(marker.length))
        }
        setStep(record, step, { status: 'done' })
      }
    }
  }

  function toResult(record: TransferRecord): TransferResult {
    const { plan, context, steps } = record
    const done = record.status === 'done'
    const sourceRemoved = done && plan.kind === 'merge' && plan.removeSource && steps.removeSource?.after === 0

    let sourceQuantity = context.sourceQuantity
    if (done && plan.kind !== 'whole') {
      sourceQuantity = steps.removeSource?.after ?? steps.decrementSource?.after ?? sourceQuantity
    }

    const targetPath = context.targetPath ?? [context.targetLocation]
    const sourcePath = context.sourcePath ?? (context.sourceLocation ? [context.sourceLocation] : [])

    let target: TransferResult['target'] = null
    if (done) {
      const at = { location: context.targetLocation, path: targetPath }
      if (plan.kind === 'whole') {
        target = { id: plan.itemId, assetId: context.itemAssetId ?? '', name: context.itemName, quantity: plan.quantity, ...at }
      }
      else if (plan.kind === 'merge') {
        target = {
          id: plan.mergeIntoId,
          assetId: context.mergeIntoAssetId ?? '',
          name: context.mergeIntoName ?? context.itemName,
          quantity: steps.incrementTarget?.after ?? (context.mergeIntoQuantity ?? 0) + plan.quantity,
          ...at,
        }
      }
      else if (record.copyId) {
        target = { id: record.copyId, assetId: record.copyAssetId ?? '', name: context.itemName, quantity: plan.quantity, ...at }
      }
    }

    return {
      opId: record.opId,
      status: record.status,
      actor: record.actor ?? null,
      createdAt: record.createdAt,
      kind: plan.kind,
      quantity: plan.quantity,
      source: {
        id: plan.itemId,
        name: context.itemName,
        quantity: sourceQuantity,
        location: plan.kind === 'whole' && done ? context.targetLocation : context.sourceLocation,
        path: plan.kind === 'whole' && done ? targetPath : sourcePath,
      },
      sourceRemoved,
      target,
      message: record.message,
      via: record.via,
    }
  }

  /** Drives the saga forward from wherever it stopped. Caller must hold the locks. */
  async function run(record: TransferRecord, background = false): Promise<TransferResult> {
    record.attempts += 1
    // A request from an earlier attempt whose outcome is still unknown.
    let inDoubt = Object.values(record.steps).some(step => step.status === 'sent')
    try {
      for (const step of stepsFor(record.plan)) {
        if (record.steps[step]?.status === 'done') continue
        for (let tries = 1; ; tries++) {
          try {
            await runStep(record, step)
            break
          }
          catch (error) {
            if (!isServerError(error) || tries === STEP_TRIES) throw error
            // Repeating a step first compares it with Homebox, exactly as after a restart.
            inDoubt = true
            await new Promise(resolve => setTimeout(resolve, tries * 100))
          }
        }
      }
      record.status = 'done'
      // Stays if the terminal stops before the check below is over.
      record.message = record.plan.kind === 'split' ? UID_UNCHECKED : null
    }
    catch (error) {
      const steps = Object.values(record.steps)
      const untouched = steps.every(step => step.status === 'pending')
      // A non-transient HTTP error is a definite answer: the last `sent` write was rejected, not applied.
      const rejected = error instanceof HomeboxError && !isTransient(error)
        && !inDoubt && steps.every(step => step.status !== 'done')
      const status = error instanceof HomeboxError ? error.status : null
      if (background) record.serverErrors = isServerError(error) ? (record.serverErrors ?? 0) + 1 : 0

      if (error instanceof Impossible) {
        record.status = 'failed'
        record.message = error.message
      }
      else if (error instanceof NeedsAttention) {
        record.status = 'needs_attention'
        record.message = error.message
      }
      else if (untouched || rejected) {
        record.status = 'failed'
        record.message = isTransient(error)
          ? 'Homebox недоступен. Данные не изменены, повторите попытку.'
          : `Homebox отклонил операцию, данные не изменены: ${(error as Error).message}`
      }
      else if (status === 401 || status === 403) {
        record.status = 'pending'
        record.message = 'Homebox отклонил ключ доступа посреди операции. Она завершится сама, когда ключ исправят; повторять её не нужно.'
      }
      else if (isTransient(error) && (record.serverErrors ?? 0) < MAX_SERVER_ERRORS) {
        // A write may have reached Homebox: only finishing the saga keeps the data consistent.
        record.status = 'pending'
        record.message = 'Связь с Homebox прервалась. Операция будет завершена автоматически, повторять её не нужно.'
      }
      else {
        record.status = 'needs_attention'
        record.message = `Операция прервана на середине: ${(error as Error).message}. Проверьте данные в Homebox.`
      }
    }
    record.result = toResult(record)
    save(record)
    if (record.status === 'done' && record.plan.kind === 'split') {
      record.message = await uidNotice(record.copyAssetId ?? '')
      record.result = toResult(record)
      save(record)
    }
    return record.result
  }

  async function execute(input: TransferInput, actor: Actor, via?: Via): Promise<TransferResult> {
    return withLocks([`op:${input.opId}`], async () => {
      const existing = journal.get(input.opId)
      if (existing) {
        if (!sameRequest(existing.input, input) || existing.actor?.id !== actor.id) {
          throw new TransferError('OP_CONFLICT', 'Идентификатор операции уже использован для другого перемещения')
        }
        if (existing.status !== 'pending') return existing.result ?? toResult(existing)
        return withLocks(lockKeys(existing.input), () => run(existing))
      }

      return withLocks(lockKeys(input), async () => {
        refuseBusy(lockKeys(input))
        // Fresh reads under the item lock: the expected-quantity check is meaningful here.
        const { plan: accepted, context } = await plan(input)
        const timestamp = now()
        const record: TransferRecord = {
          opId: input.opId,
          status: 'pending',
          actor: { id: actor.id, name: actor.name },
          via,
          input,
          plan: accepted,
          context,
          steps: {},
          copyId: null,
          result: null,
          message: null,
          attempts: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        }
        if (!journal.insert(record)) {
          throw new TransferError('OP_CONFLICT', 'Операция с таким идентификатором уже существует')
        }
        return run(record)
      })
    })
  }

  /**
   * What became of an operation; `null` — the server has not accepted it. Its request may be still
   * reading from Homebox before it gets into the journal, so «no such operation» waits for it to end.
   */
  async function getResult(opId: string): Promise<TransferResult | null> {
    if (!journal.get(opId)) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const settled = await Promise.race([
        withLocks([`op:${opId}`], async () => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), RESULT_WAIT_MS)
        }),
      ])
      clearTimeout(timer)
      if (!settled) throw new TransferError('BUSY', 'Перемещение ещё проверяется по Homebox. Подождите.')
    }
    const record = journal.get(opId)
    if (!record) return null
    // Results stored before sign-in existed lack who/when, those finished by a version without MCP lack `via`.
    return record.result ? { ...record.result, actor: record.actor ?? null, createdAt: record.createdAt, via: record.via } : toResult(record)
  }

  /** Finishes operations interrupted by a crash or a Homebox outage. */
  async function resumePending() {
    const results: TransferResult[] = []
    for (const pending of journal.listByStatus('pending')) {
      results.push(await withLocks([`op:${pending.opId}`], async () => {
        const record = journal.get(pending.opId)!
        if (record.status !== 'pending') return record.result ?? toResult(record)
        return withLocks(lockKeys(record.input), () => run(record, true))
      }))
    }
    return results
  }

  function toEntry(record: TransferRecord): JournalEntry {
    const result = record.result ?? toResult(record)
    const { context, plan } = record
    return {
      opId: record.opId,
      createdAt: record.createdAt,
      actor: record.actor ?? null,
      status: record.status,
      kind: plan.kind,
      quantity: plan.quantity,
      item: { id: plan.itemId, name: context.itemName, assetId: context.itemAssetId ?? '' },
      from: context.sourcePath ?? (context.sourceLocation ? [context.sourceLocation] : []),
      to: context.targetPath ?? [context.targetLocation],
      target: result.target
        ? { id: result.target.id, name: result.target.name, assetId: result.target.assetId, quantity: result.target.quantity }
        : null,
      sourceRemoved: result.sourceRemoved,
      message: record.message,
      via: record.via,
    }
  }

  /** The transfer report: every operation in the period, newest first. */
  function listJournal(filter: JournalFilter): JournalEntry[] {
    const entries = journal.listBetween(filter.from, filter.to, filter.userId).map(toEntry)
    const words = normalize(filter.q ?? '').split(' ').filter(Boolean)
    if (!words.length) return entries
    return entries.filter((entry) => {
      const text = normalize([
        entry.item.name,
        entry.item.assetId,
        entry.target?.assetId ?? '',
        ...entry.from.map(p => p.name),
        ...entry.to.map(p => p.name),
      ].join(' '))
      return words.every(word => text.includes(word))
    })
  }

  /** Forgets finished operations older than `years` (0 keeps everything). Returns how many were deleted. */
  function purgeJournal(years: number) {
    if (!(years > 0)) return 0
    const cutoff = deps.now?.() ?? new Date()
    const before = new Date(cutoff)
    before.setUTCFullYear(before.getUTCFullYear() - years)
    return journal.deleteBefore(before.toISOString())
  }

  /**
   * Versions before BUSY could leave several unfinished operations on one record. Finishing them one
   * by one spoils the count, so a person has to look. Runs before anything else can touch them.
   */
  function stopOverlapping() {
    const pending = journal.listByStatus('pending')
    const users = new Map<string, number>()
    for (const id of pending.flatMap(touches)) users.set(id, (users.get(id) ?? 0) + 1)
    for (const record of pending) {
      if (!touches(record).some(id => users.get(id)! > 1)) continue
      record.status = 'needs_attention'
      record.message = `Несколько незавершённых перемещений одной записи «${record.context.itemName}». Проверьте количество на обеих полках в Homebox.`
      record.result = toResult(record)
      save(record)
    }
  }
  stopOverlapping()

  return { preview, previewAll, execute, getResult, resumePending, findMergeCandidates, listJournal, purgeJournal }
}
