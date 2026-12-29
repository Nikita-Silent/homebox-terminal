import { describe, expect, it } from 'vitest'
import { canSplit, keepChosen, pathText, pieces } from './format'

describe('format', () => {
  it('joins a location path with slashes', () => {
    expect(pathText([{ name: 'Склад 1' }, { name: 'Полка 01' }])).toBe('Склад 1 / Полка 01')
    expect(pathText([])).toBe('')
  })

  it('prints pieces', () => {
    expect(pieces(5)).toBe('5 шт.')
  })

  it('lets only a whole number above 1 be divided, and keeps the chosen part while it can be taken', () => {
    expect([0, 0.5, 1, 2, 2.5].map(canSplit)).toEqual([false, false, false, true, false])
    // chosen, has → to move
    for (const [chosen, has, expected] of [[3, 5, 3], [7, 5, 5], [7, 1, 1], [1, 0, 0], [0, 5, 1], [1, 2.3, 2.3], [2.5, 5, 2]] as const) {
      expect(keepChosen(chosen, has), `${chosen} of ${has}`).toBe(expected)
    }
  })
})
