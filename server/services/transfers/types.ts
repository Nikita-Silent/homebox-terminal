import type { HomeboxClient } from '../../homebox/client'
import type {
  Actor,
  LocationRef,
  TerminalErrorCode,
  TransferInput,
  TransferResult,
  TransferStatus,
  Via,
} from '../../../shared/types/terminal'

/** The part of the Homebox client the transfer service depends on (lets tests use a fake). */
export type HomeboxPort = Pick<
  HomeboxClient,
  'getEntity' | 'listItems' | 'getByAssetId' | 'getPath' | 'patchEntity' | 'duplicateEntity' | 'renameEntity' | 'deleteEntity'
>

/** What the saga will do. Fixed when the operation is first accepted. */
export type TransferPlan
  = | { kind: 'whole', itemId: string, targetLocationId: string, quantity: number }
    | {
      kind: 'merge'
      itemId: string
      targetLocationId: string
      quantity: number
      mergeIntoId: string
      /** The whole quantity moves, so the emptied source record is deleted. */
      removeSource: boolean
    }
    | { kind: 'split', itemId: string, targetLocationId: string, quantity: number }

export type StepName
  = | 'move'
    | 'copy'
    | 'placeCopy'
    | 'incrementTarget'
    | 'decrementSource'
    | 'removeSource'
    | 'renameCopy'

/**
 * `sent` means the request may or may not have reached Homebox (crash, timeout).
 * For quantity steps `before`/`after` make the retry decidable: Homebox holding `after`
 * means the write was applied, `before` means it was not, anything else needs a human.
 */
export interface StepState {
  status: 'pending' | 'sent' | 'done'
  before?: number
  after?: number
  /** `copy`: when the request was last really sent. Absent in records made before it was kept. */
  sentAt?: string
  /** `copy`: Homebox answered 500, so the request is over and not still running. */
  answered?: boolean
}

/** Names captured when the operation was accepted, so results can be shown without extra requests. */
export interface TransferContext {
  itemName: string
  itemAssetId?: string
  /** Root → location paths, for printing on the result label. Optional: older journal records lack them. */
  sourcePath?: LocationRef[]
  targetPath?: LocationRef[]
  mergeIntoAssetId?: string | null
  sourceQuantity: number
  sourceLocation: LocationRef | null
  targetLocation: LocationRef
  mergeIntoName: string | null
  mergeIntoQuantity: number | null
}

export interface TransferRecord {
  opId: string
  status: TransferStatus
  /** Who confirmed the transfer. Absent in records made before sign-in existed. */
  actor?: Actor | null
  /** The MCP token it came through. Absent for the terminal. */
  via?: Via
  input: TransferInput
  plan: TransferPlan
  context: TransferContext
  steps: Partial<Record<StepName, StepState>>
  /** Id of the Item created at the target by a `split`. */
  copyId: string | null
  copyAssetId?: string | null
  /** What a person has to fix although the operation is done. */
  notice?: string
  result: TransferResult | null
  message: string | null
  attempts: number
  /** Consecutive 500 answers while the server finishes the operation in the background. */
  serverErrors?: number
  createdAt: string
  updatedAt: string
}

export interface TransferJournal {
  get: (opId: string) => TransferRecord | null
  /** Returns false when a record with this opId already exists. */
  insert: (record: TransferRecord) => boolean
  update: (record: TransferRecord) => void
  listByStatus: (status: TransferStatus) => TransferRecord[]
  /** Records created in [from, to), newest first. */
  listBetween: (from: string, to: string, actorId?: string) => TransferRecord[]
  /** Deletes finished records created before `before`; returns how many. */
  deleteBefore: (before: string) => number
}

export class TransferError extends Error {
  readonly code: TerminalErrorCode

  constructor(code: TerminalErrorCode, message: string) {
    super(message)
    this.name = 'TransferError'
    this.code = code
  }
}

// Steps that add stock at the target run before the steps that remove it from the source:
// an interruption can leave a temporary surplus, never a loss.
export function stepsFor(plan: TransferPlan): StepName[] {
  switch (plan.kind) {
    case 'whole': return ['move']
    case 'merge': return ['incrementTarget', plan.removeSource ? 'removeSource' : 'decrementSource']
    case 'split': return ['copy', 'placeCopy', 'decrementSource', 'renameCopy']
  }
}
