import { registerEndpoint } from '@nuxt/test-utils/runtime'
import { getQuery, readBody } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { mountPage as mountSuspended, scan, settle } from '~/test/mount'
import type { TransferInput, TransferPreview, TransferPreviewInput, TransferResult } from '#shared/types/terminal'
import { admin, item, signInAs, staff, tree } from '~/test/fixtures'
import CartPage from './cart.vue'
import LoginPage from './login.vue'
import MovePage from './item/[id]/move.vue'

function press(key: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key }))
}



afterEach(() => vi.restoreAllMocks())

describe('sign-in page', () => {
  const people = [{ id: '11111111-1111-4111-8111-111111111111', name: 'Иван Петров' }, { id: '22222222-2222-4222-8222-222222222222', name: 'Анна' }]
  let attempts: unknown[]

  beforeEach(() => {
    signInAs(null)
    attempts = []
    registerEndpoint('/api/auth/users', () => people)
    registerEndpoint('/api/auth/login', {
      method: 'POST',
      handler: async (event) => {
        const body = await readBody(event)
        attempts.push(body)
        if (body.pin !== '4826') throw createError({ statusCode: 422, data: { code: 'WRONG_PIN', message: 'Неверный PIN. Осталось попыток: 4' } })
        return { ...staff, id: body.userId }
      },
    })
  })

  it('asks who works and lets one choose', async () => {
    const page = await mountSuspended(LoginPage)
    expect(page.text()).toContain('Кто работает?')
    await page.findAll('li button').at(0)!.trigger('click')
    expect(page.text()).toContain('Иван Петров')
    expect(page.text()).toContain('Личный PIN')
    await page.find('button[type="button"]').trigger('click')
    expect(page.text()).toContain('Кто работает?')
  })

  it('takes the PIN from the keypad, never shows it, and needs 4 digits', async () => {
    const page = await mountSuspended(LoginPage)
    await page.findAll('li button').at(0)!.trigger('click')
    const key = (label: string) => page.findAll('[aria-label="Клавиатура PIN"] button').find(b => b.text() === label || b.attributes('aria-label') === label)!
    const submit = page.find('button[type="submit"]')
    for (const d of ['4', '8', '2']) await key(d).trigger('click')
    expect(page.find('[role="status"]').attributes('aria-label')).toBe('Введено цифр: 3')
    expect(page.text()).not.toContain('482')
    expect(submit.attributes('disabled')).toBeDefined()
    await key('Стереть цифру').trigger('click')
    for (const d of ['2', '6']) await key(d).trigger('click')
    expect(submit.attributes('disabled')).toBeUndefined()
  })

  it('reports a wrong PIN, clears it, and signs in with the right one from the keyboard', async () => {
    const page = await mountSuspended(LoginPage, { route: '/login?next=/cart' })
    await page.findAll('li button').at(0)!.trigger('click')
    for (const k of ['1', '1', '1', '1', 'Enter']) press(k)
    await settle()
    expect(page.text()).toContain('Неверный PIN. Осталось попыток: 4')
    expect(page.find('[role="status"]').attributes('aria-label')).toBe('Введено цифр: 0')
    for (const k of ['4', '8', '2', '6', 'Enter']) press(k)
    await settle()
    expect(attempts).toEqual([
      { userId: people[0]!.id, pin: '1111' },
      { userId: people[0]!.id, pin: '4826' },
    ])
    expect(useAuth().user.value?.name).toBe('Иван Петров')
  })

  it('caps the PIN at 8 digits and goes back on Escape', async () => {
    const page = await mountSuspended(LoginPage)
    await page.findAll('li button').at(1)!.trigger('click')
    for (const k of '1234567890') press(k)
    await flushPromises()
    expect(page.find('[role="status"]').attributes('aria-label')).toBe('Введено цифр: 8')
    press('Escape')
    await flushPromises()
    expect(page.text()).toContain('Кто работает?')
  })

  it('Enter presses a focused button, and sends the PIN from anywhere else', async () => {
    const page = await mountSuspended(LoginPage, { attachTo: document.body })
    await page.findAll('li button').at(0)!.trigger('click')
    for (const digit of '1111') press(digit)
    await flushPromises()
    const other = page.findAll('button').find((b: { text: () => string }) => b.text().includes('Другой сотрудник'))!
    // The browser presses the button by itself unless the key is taken away from it.
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    other.element.dispatchEvent(enter)
    await settle(50)
    expect(enter.defaultPrevented).toBe(false)
    expect(attempts).toHaveLength(0)
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(attempts).toHaveLength(1))
    // A tapped digit does not take the focus, so Enter after it still sends.
    const tap = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    page.find('[aria-label="Клавиатура PIN"] button').element.dispatchEvent(tap)
    expect(tap.defaultPrevented).toBe(true)
  })

  it('explains an automatic sign-out', async () => {
    const idle = await mountSuspended(LoginPage, { route: '/login?reason=idle' })
    expect(idle.text()).toContain('Терминал закрылся после бездействия')
  })

  it('explains how to get the first administrator when nobody is set up', async () => {
    registerEndpoint('/api/auth/users', () => [])
    const empty = await mountSuspended(LoginPage)
    expect(empty.text()).toContain('Сотрудники не заведены')
    expect(empty.text()).toContain('NUXT_ADMIN_PIN')
  })
})

/** The answer about `code` waits until it is released; the other codes answer at once. */
function slowLookup(code: string, answers: Record<string, unknown>) {
  let release = () => {}
  const wait = new Promise<void>((resolve) => { release = resolve })
  registerEndpoint('/api/items/lookup', async (event) => {
    const asked = String(getQuery(event).code)
    if (asked === code) await wait
    return answers[asked]
  })
  return release
}

type Line = Partial<TransferPreview> | { error: [code: string, message: string] }

/** The cart checks all its lines in one request; `answer` is asked about each. */
function answerPreviews(answer: (move: TransferPreviewInput) => Line | Promise<Line>) {
  registerEndpoint('/api/transfers/previews', { method: 'POST', handler: async event =>
    Promise.all((await readBody<TransferPreviewInput[]>(event)).map(async (move) => {
      const line = await answer(move)
      return 'error' in line ? { error: { code: line.error[0], message: line.error[1] } } : { preview: line }
    })),
  })
}

describe('cart page', () => {
  const shelf2 = { id: 'shelf2', name: 'Полка 02' }
  let previews: Record<string, Line>
  let moves: Record<string, unknown>[]
  let reject: Set<string>

  function preview(itemId: string, extra: Partial<TransferPreview> = {}): Partial<TransferPreview> {
    return { kind: 'split', quantity: 1, mergeCandidates: [], suggestedMergeIntoId: null, item: item(itemId) as never, target: { ...shelf2, path: [] }, ...extra }
  }

  beforeEach(() => {
    signInAs(staff)
    useCart().clear()
    moves = []
    reject = new Set()
    previews = { a: preview('a', { kind: 'whole' }), b: preview('b') }
    registerEndpoint('/api/locations/tree', () => tree)
    for (const id of ['a', 'b', 'c']) registerEndpoint(`/api/items/${id}`, () => ({ ...item(id, id === 'b' ? 40 : 1), locationPath: [] }))
    registerEndpoint('/api/items/lookup', (event) => {
      const code = String(getQuery(event).code)
      if (code === 'SHELF2') return { items: [], location: shelf2 }
      return { items: code === 'ITEMC' ? [item('c')] : [], location: null }
    })
    answerPreviews(({ itemId }) => previews[itemId]!)
    registerEndpoint('/api/transfers', {
      method: 'POST',
      handler: async (event) => {
        const body = await readBody(event)
        moves.push(body)
        if (reject.has(body.itemId)) throw createError({ statusCode: 409, data: { code: 'STALE', message: 'Количество изменилось' } })
        return { opId: body.opId, status: 'done', kind: 'split', quantity: body.quantity, source: { id: body.itemId, name: `Item ${body.itemId}` }, target: { location: shelf2, assetId: `NEW-${body.itemId}` }, sourceRemoved: false, actor: staff, createdAt: '' } as unknown as TransferResult
      },
    })
  })

  const moveButton = (page: Awaited<ReturnType<typeof mountSuspended>>) => page.findAll('button').find((b: { text: () => string }) => b.text().includes('Переместить всё'))!

  it('is empty until something is scanned or added', async () => {
    const page = await mountSuspended(CartPage)
    expect(page.text()).toContain('Корзина пуста')
    scan('ITEMC')
    await settle()
    expect(page.text()).toContain('Item c')
    scan('ITEMC')
    await settle()
    expect(page.text()).toContain('«Item c» уже в корзине')
    expect(useCart().count.value).toBe(1)
  })

  it('checks every line against the scanned shelf before allowing the move', async () => {
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    await settle()
    expect(moveButton(page).attributes('disabled')).toBeDefined()
    scan('SHELF2')
    await settle()
    expect(page.text()).toContain('Запись переедет целиком')
    expect(page.text()).toContain('Появится новая запись со своим UID')
    expect(page.text()).toContain('2 поз. · 2 шт.')
    expect(moveButton(page).attributes('disabled')).toBeUndefined()
  })

  it('takes a fractional quantity as a whole, without offering a part', async () => {
    registerEndpoint('/api/items/b', () => ({ ...item('b', 2.5), locationPath: [] }))
    useCart().add(item('b', 2.5))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(500)
    expect(page.find('[aria-label^="Количество «Item b»"]').exists()).toBe(false)
    expect(page.text()).toContain('1 поз. · 2.5 шт.')
    await moveButton(page).trigger('click')
    await settle()
    expect(moves).toEqual([expect.objectContaining({ itemId: 'b', quantity: 2.5, expectedQuantity: 2.5 })])
  })

  it('shows the lines as being checked from the scan to the answer, never as wrong', async () => {
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    await settle()
    const seen = new Set<string>()
    const watching = new MutationObserver(() => {
      if (page.text().includes('Проверьте строк')) seen.add('wrong')
      if (page.text().includes('Проверяем по Homebox')) seen.add('checking')
    })
    watching.observe(page.element.parentElement ?? page.element, { subtree: true, childList: true, characterData: true, attributes: true })
    scan('SHELF2')
    await settle(500)
    watching.disconnect()
    expect([...seen]).toEqual(['checking'])
    expect(moveButton(page).attributes('disabled')).toBeUndefined()

    // A new quantity is checked anew: the old answer does not let the move start.
    useCart().lines.value[0]!.quantity = 2
    await flushPromises()
    expect(page.text()).toContain('Проверяем по Homebox')
    expect(moveButton(page).attributes('disabled')).toBeDefined()
    await settle(500)
    expect(moveButton(page).attributes('disabled')).toBeUndefined()
  })

  it('waits for a choice where the shelf has several matching records', async () => {
    previews.b = preview('b', {
      kind: 'merge',
      mergeCandidates: [item('x', 35, { assetId: '000-017' }), item('y', 5, { assetId: '000-028' })],
    })
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle()
    expect(page.text()).toContain('выберите, к какой добавить')
    expect(moveButton(page).attributes('disabled')).toBeDefined()
    await page.findAll('[role="radio"]').find(b => b.text().includes('000-017'))!.trigger('click')
    expect(moveButton(page).attributes('disabled')).toBeUndefined()
    await moveButton(page).trigger('click')
    await settle()
    expect(moves).toEqual([expect.objectContaining({ itemId: 'b', mergeIntoId: 'x', targetLocationId: 'shelf2', quantity: 1, expectedQuantity: 40 })])
  })

  it('blocks a line that cannot move and lets it be removed', async () => {
    previews.a = { error: ['VALIDATION', 'Оборудование уже находится в этой локации'] }
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle()
    expect(page.text()).toContain('уже находится в этой локации')
    expect(page.text()).toContain('Проверьте строк: 1')
    expect(moveButton(page).attributes('disabled')).toBeDefined()
    // The bar leads to the line that needs a look.
    await page.findAll('button').find(b => b.text().includes('Проверьте строк: 1'))!.trigger('click')
    await settle(0)
    expect(page.find('#line-a').classes()).toContain('outline-ink')
    await page.find('[aria-label="Убрать «Item a» из корзины"]').trigger('click')
    await settle()
    expect(moveButton(page).attributes('disabled')).toBeUndefined()
  })

  it('reads every item anew when it opens, a few at a time', async () => {
    let running = 0
    let most = 0
    for (let i = 0; i < 10; i++) {
      useCart().add(item(`n${i}`, 5))
      registerEndpoint(`/api/items/n${i}`, async () => {
        most = Math.max(most, ++running)
        await new Promise(resolve => setTimeout(resolve, 5))
        running--
        return { ...item(`n${i}`, 7), locationPath: [] }
      })
    }
    await mountSuspended(CartPage)
    await vi.waitFor(() => expect(useCart().lines.value.map(line => line.item.quantity)).toEqual(Array(10).fill(7)))
    expect(most).toBe(3)
  })

  it('takes back a removal or a clearing with «Вернуть», quantities included', async () => {
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    useCart().lines.value[1]!.quantity = 7
    const page = await mountSuspended(CartPage)
    await settle()
    await page.find('[aria-label="Убрать «Item a» из корзины"]').trigger('click')
    expect(page.text()).toContain('Убрано: «Item a»')
    await page.findAll('button').find(b => b.text().includes('Очистить'))!.trigger('click')
    expect(useCart().count.value).toBe(0)
    await page.findAll('button').find(b => b.text().includes('Вернуть'))!.trigger('click')
    expect(useCart().lines.value.map(l => [l.item.id, l.quantity])).toEqual([['a', 1], ['b', 7]])
    expect(page.findAll('button').some(b => b.text().includes('Вернуть'))).toBe(false)
  })

  it('keeps every line one row: the quantity opens on its own key', async () => {
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    await settle()
    expect(page.find('input[inputmode="numeric"]').exists()).toBe(false)
    await page.find('[aria-label^="Количество «Item b»"]').trigger('click')
    expect(page.find('input[inputmode="numeric"]').exists()).toBe(true)
  })

  it('moves lines one by one, each once, and empties the cart', async () => {
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle()
    await moveButton(page).trigger('click')
    await settle()
    expect(moves.map(m => m.itemId)).toEqual(['a', 'b'])
    expect(new Set(moves.map(m => m.opId)).size).toBe(2)
    expect(useCart().count.value).toBe(0)
    expect(page.text()).toContain('Перемещено: 2')
    expect(page.text()).toContain('NEW-b')
  })

  it('keeps failed lines with the reason and moves the rest', async () => {
    reject.add('a')
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle()
    await moveButton(page).trigger('click')
    await settle()
    expect(useCart().lines.value.map(l => l.item.id)).toEqual(['a'])
    expect(page.text()).toContain('Перемещено 1 из 2. Не перемещено: «Item a» — Количество изменилось')
    expect(page.text()).toContain('Перемещено: 1')
  })

  it('reports what really happened: an unfinished move is not counted as moved', async () => {
    registerEndpoint('/api/transfers', {
      method: 'POST',
      handler: async (event) => {
        const body = await readBody(event)
        const status = body.itemId === 'a' ? 'done' : 'needs_attention'
        return { opId: body.opId, status, kind: 'split', quantity: body.quantity, source: { id: body.itemId, name: `Item ${body.itemId}` }, target: { location: shelf2, assetId: '' }, sourceRemoved: false, actor: staff, createdAt: '', message: null } as unknown as TransferResult
      },
    })
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle()
    await moveButton(page).trigger('click')
    await settle()
    expect(page.find('section[aria-label="Перемещено"]').text()).toContain('Перемещено: 1')
    expect(page.find('section[aria-label="Перемещено"]').text()).not.toContain('Item b')
    expect(page.find('section[aria-label="Нужна проверка"]').text()).toContain('Item b')
  })

  describe('after a lost answer', () => {
    let server: ReturnType<typeof losingServer>
    const line = () => useCart().lines.value[0]
    async function openWithClips() {
      const page = await mountSuspended(CartPage)
      scan('SHELF2')
      await settle(500)
      return page
    }
    beforeEach(() => {
      server = losingServer()
      useCart().add(item('b', 40))
    })

    it('finds the move that was made and does not send it again', async () => {
      const page = await openWithClips()
      server.loseAnswers = 1
      await moveButton(page).trigger('click')
      await settle()
      expect(page.text()).toContain('Перемещено: 1')
      expect(useCart().count.value).toBe(0)
      expect(server.posts).toHaveLength(1)
    })

    it('says that it is checking, does not let the line be sent again, and finishes by itself', async () => {
      const page = await openWithClips()
      server.loseAnswers = 1
      server.down = true
      await moveButton(page).trigger('click')
      await settle()
      expect(page.text()).toContain('Проверяем, выполнено ли')
      expect(page.text()).toContain('1 шт. → «Полка 02»')
      expect(page.text()).toContain('Перемещено 0 из 1. Проверяется: 1.')
      const button = page.findAll('button').find(b => b.text().includes('Проверяем…'))!
      expect(button.attributes('disabled')).toBeDefined()
      await button.trigger('click')
      expect(page.find('[aria-label^="Убрать"]').attributes('disabled')).toBeDefined()
      server.down = false
      await settle(3200)
      expect(page.text()).toContain('Перемещено: 1')
      expect(server.posts).toHaveLength(1)
    }, 10_000)

    it('repeats a move the server never got as the same operation', async () => {
      const page = await openWithClips()
      server.dropRequests = 1
      server.down = true
      await moveButton(page).trigger('click')
      await settle()
      server.down = false
      await settle(3200)
      expect(page.text()).toContain('Сервер не принял перемещение')
      await moveButton(page).trigger('click')
      await settle()
      expect(page.text()).toContain('Перемещено: 1')
      expect(server.posts).toHaveLength(2)
      expect(server.posts[1]).toEqual(server.posts[0])
    }, 10_000)

    it('still knows about the move after the page was reloaded', async () => {
      const body = { opId: 'before-reload', itemId: 'b', targetLocationId: 'shelf2', quantity: 1, expectedQuantity: 40, expectedLocationId: 'shelf', mergeIntoId: null }
      line()!.sent = body
      server.accept(body)
      const page = await mountSuspended(CartPage)
      await settle()
      expect(page.text()).toContain('Перемещено: 1')
      expect(useCart().count.value).toBe(0)
      expect(server.posts).toHaveLength(0)
    })

    it('keeps checking while the server is still busy with the request', async () => {
      const body = { opId: 'slow', itemId: 'b', targetLocationId: 'shelf2', quantity: 1, expectedQuantity: 40, expectedLocationId: 'shelf', mergeIntoId: null }
      line()!.sent = body
      server.accept(body)
      server.accepting = true
      const page = await mountSuspended(CartPage)
      await settle()
      expect(page.text()).toContain('Проверяем, выполнено ли')
      server.accepting = false
      await settle(3200)
      expect(page.text()).toContain('Перемещено: 1')
    }, 10_000)

    it('keeps the reason of a refused line when another line is found', async () => {
      useCart().add(item('a'))
      const page = await openWithClips()
      server.refuse.a = [409, 'STALE', 'Количество изменилось']
      server.loseAnswers = 1
      server.down = true
      useCart().lines.value.reverse()
      await moveButton(page).trigger('click')
      await settle()
      expect(page.text()).toContain('Не перемещено: «Item a» — Количество изменилось')
      server.down = false
      await settle(3300)
      expect(page.text()).toContain('Перемещено: 1')
      expect(page.text()).toContain('Не перемещено: «Item a» — Количество изменилось')
    }, 10_000)

    it('after an internal failure asks whether the move was made, and shows the reason when it was not', async () => {
      const page = await openWithClips()
      server.refuse.b = [500, 'INTERNAL', 'Внутренняя ошибка сервера']
      await moveButton(page).trigger('click')
      await settle(500)
      expect(page.text()).toContain('Не перемещено: «Item b» — Внутренняя ошибка сервера')
      expect(line()!.sent).toBeUndefined()

      server.refuse = {}
      server.failAfter = true
      await moveButton(page).trigger('click')
      await settle()
      expect(page.text()).toContain('Перемещено: 1')
      expect(server.posts).toHaveLength(2)
    })
  })

  describe('left while a move is under way', () => {
    let server: ReturnType<typeof losingServer>
    async function pressAndHold() {
      server = losingServer()
      const release = server.hold()
      useCart().add(item('a'))
      useCart().add(item('b', 40))
      const page = await mountSuspended(CartPage)
      scan('SHELF2')
      await settle(500)
      await moveButton(page).trigger('click')
      await vi.waitFor(() => expect(server.posts).toHaveLength(1))
      return { page, release }
    }

    it('stops when the employee signs out: the next one neither sends nor loses anything', async () => {
      const { release } = await pressAndHold()
      signInAs(null)
      await settle(0)
      signInAs(admin)
      await settle(0)
      useCart().add(item('a'))
      release()
      await settle()
      expect(server.posts.map(p => p.itemId)).toEqual(['a'])
      expect(useCart().lines.value.map(l => l.item.id)).toEqual(['a'])
      useCart().clear()
      signInAs(staff)
      await settle(0)
      expect(useCart().lines.value.map(l => [l.item.id, !!l.sent])).toEqual([['a', true], ['b', false]])
    })

    it('stops when the page is closed, and tells how it ended on the next visit', async () => {
      const { page, release } = await pressAndHold()
      page.unmount()
      useCart().remove('b')
      release()
      await settle()
      expect(server.posts.map(p => p.itemId)).toEqual(['a'])
      const again = await mountSuspended(CartPage)
      await settle()
      expect(again.text()).toContain('Перемещено: 1')
      expect(useCart().count.value).toBe(0)
    })
  })

  describe('when answers come out of order', () => {
    const shelves = { SHELF1: { items: [], location: { id: 'shelf', name: 'Полка 01' } }, SHELF2: { items: [], location: shelf2 } }

    it.each([
      ['scanned after it', async () => scan('SHELF2')],
      ['chosen by hand after it', async (page: Awaited<ReturnType<typeof mountSuspended>>) => {
        await page.findAll('button').find((b: { text: () => string }) => b.text().includes('Склад 2Полка 02'))!.trigger('click')
      }],
    ])('a shelf label answered late does not replace the shelf %s', async (_, choose) => {
      localStorage.setItem('hbt:recent-locations', JSON.stringify([{ id: 'shelf2', name: 'Полка 02', path: 'Склад 2 / Полка 02' }]))
      const release = slowLookup('SHELF1', shelves)
      const checked: string[] = []
      answerPreviews((move) => {
        checked.push(move.targetLocationId)
        return previews[move.itemId]!
      })
      useCart().add(item('b', 40))
      const page = await mountSuspended(CartPage)
      await settle()
      scan('SHELF1')
      await choose(page)
      await settle(500)
      release()
      await settle(500)
      expect(checked).toEqual(['shelf2'])
    })

    it('an item scanned after a shelf does not cancel the shelf', async () => {
      const release = slowLookup('SHELF1', { ...shelves, ITEMC: { items: [item('c')], location: null } })
      const checked: string[] = []
      answerPreviews((move) => {
        checked.push(move.targetLocationId)
        return preview(move.itemId)
      })
      await mountSuspended(CartPage)
      scan('SHELF1')
      scan('ITEMC')
      await settle(500)
      release()
      await settle(500)
      expect(checked).toEqual(['shelf'])
    })

    it('a check against the previous shelf is discarded', async () => {
      slowLookup('', shelves)
      let release = () => {}
      const wait = new Promise<void>((resolve) => { release = resolve })
      answerPreviews(async (move) => {
        if (move.targetLocationId === 'shelf2') return previews.b!
        await wait
        return { error: ['VALIDATION', 'Ответ о прежней полке'] }
      })
      useCart().add(item('b', 40))
      const page = await mountSuspended(CartPage)
      scan('SHELF1')
      await settle(500)
      scan('SHELF2')
      await settle(500)
      expect(page.text()).toContain('Появится новая запись со своим UID')
      release()
      await settle(500)
      expect(page.text()).not.toContain('Ответ о прежней полке')
      expect(page.text()).toContain('Появится новая запись со своим UID')
    })
  })

  it('shows the reason in every line when the check itself fails', async () => {
    registerEndpoint('/api/transfers/previews', { method: 'POST', handler: () => {
      throw createError({ statusCode: 502, data: { code: 'HOMEBOX_UNAVAILABLE', message: 'Homebox не отвечает' } })
    } })
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(500)
    for (const id of ['a', 'b']) expect(page.find(`#line-${id}`).text()).toContain('Homebox не отвечает')
    expect(moveButton(page).attributes('disabled')).toBeDefined()
  })

  it('checks a line again by itself once the earlier move of the record is over', async () => {
    previews.a = { error: ['BUSY', 'Предыдущее перемещение ещё не закончено'] }
    useCart().add(item('a'))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(500)
    expect(moveButton(page).attributes('disabled')).toBeDefined()
    previews.a = preview('a', { kind: 'whole' })
    await settle(3300)
    expect(moveButton(page).attributes('disabled')).toBeUndefined()
  }, 10_000)

  it('checks only the busy line again and keeps the choice made in another one', async () => {
    const asked: string[] = []
    answerPreviews(async ({ itemId }) => {
      asked.push(itemId)
      if (itemId === 'a') return { error: ['BUSY', 'Ещё не закончено'] }
      return preview('b', { kind: 'merge', mergeCandidates: [item('x', 35, { assetId: '000-017' }), item('y', 5, { assetId: '000-028' })] })
    })
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(600)
    const choice = () => page.findAll('[role="radio"]').find(b => b.text().includes('000-017'))!
    await choice().trigger('click')
    asked.length = 0
    await settle(3600)
    expect(asked.length).toBeGreaterThan(0)
    expect(new Set(asked)).toEqual(new Set(['a']))
    expect(choice().attributes('aria-checked')).toBe('true')
  }, 10_000)

  it('does not discard a check of the whole cart that starts while a busy line is read again', async () => {
    previews.a = { error: ['BUSY', 'Ещё не закончено'] }
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(600)

    const gate = () => {
      let open!: () => void
      const wait = new Promise<void>((resolve) => {
        open = resolve
      })
      return { open, wait }
    }
    const reading = gate()
    const checking = gate()
    let rereads = 0
    let checks = 0
    registerEndpoint('/api/items/a', async () => {
      rereads++
      await reading.wait
      return { ...item('a'), locationPath: [] }
    })
    answerPreviews(async ({ itemId }) => {
      if (itemId === 'a') return { error: ['BUSY', 'Ещё не закончено'] }
      checks++
      await checking.wait
      return preview('b')
    })
    await vi.waitFor(() => expect(rereads).toBe(1), 4000)
    useCart().lines.value[1]!.quantity = 2
    await vi.waitFor(() => expect(checks).toBe(1), 2000)
    reading.open()
    await settle(100)
    checking.open()
    await settle(100)
    expect(page.find('#line-b').text()).toContain('Появится новая запись')
  }, 10_000)

  it('is not stopped by a busy line that was removed while it was read again', async () => {
    previews.a = { error: ['BUSY', 'Ещё не закончено'] }
    useCart().add(item('a'))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(600)
    let finishReading = () => {}
    const reading = new Promise<void>((resolve) => { finishReading = resolve })
    let finishCheck = () => {}
    const check = new Promise<void>((resolve) => { finishCheck = resolve })
    let rereads = 0
    let checks = 0
    registerEndpoint('/api/items/a', async () => {
      rereads++
      await reading
      return { ...item('a'), locationPath: [] }
    })
    answerPreviews(async () => {
      checks++
      await check
      return preview('b')
    })
    await vi.waitFor(() => expect(rereads).toBe(1), 4000)
    await page.find('[aria-label="Убрать «Item a» из корзины"]').trigger('click')
    useCart().add(item('b', 40))
    await vi.waitFor(() => expect(checks).toBe(1), 2000)
    finishReading()
    await settle(100)
    finishCheck()
    await settle(100)
    expect(page.find('#line-b').text()).toContain('Появится новая запись')
    expect(moveButton(page).attributes('disabled')).toBeUndefined()
  }, 10_000)

  it('sends what was confirmed, even when a line is read again during the move', async () => {
    previews.b = preview('b', { kind: 'merge', mergeCandidates: [item('x', 35)], suggestedMergeIntoId: 'x' })
    let finishReading = () => {}
    const reading = new Promise<void>((resolve) => { finishReading = resolve })
    registerEndpoint('/api/items/b', async () => {
      await reading
      return { ...item('b', 2.5, { location: { id: 'room', name: 'Помещение А' } }), locationPath: [] }
    })
    let finishFirst = () => {}
    const first = new Promise<void>((resolve) => { finishFirst = resolve })
    registerEndpoint('/api/transfers', { method: 'POST', handler: async (event) => {
      const body = await readBody(event)
      moves.push(body)
      if (body.itemId === 'a') await first
      throw createError({ statusCode: 409, data: { code: 'STALE', message: 'Количество изменилось' } })
    } })
    useCart().add(item('a'))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(500)
    await moveButton(page).trigger('click')
    await vi.waitFor(() => expect(moves).toHaveLength(1))
    finishReading()
    await settle(100)
    // Nothing changes under a running move.
    expect(useCart().lines.value[1]!.item.quantity).toBe(40)
    finishFirst()
    await vi.waitFor(() => expect(moves).toHaveLength(2))
    expect(moves[1]).toMatchObject({ itemId: 'b', quantity: 1, expectedQuantity: 40, expectedLocationId: item('b', 40).location!.id, targetLocationId: 'shelf2', mergeIntoId: 'x' })
    // Refused as changed, the line stays and is checked anew.
    await settle(500)
    expect(useCart().lines.value.map(line => [line.item.id, line.sent])).toContainEqual(['b', undefined])
  })

  it('stops reading the cart during a move and calls no moved item missing', async () => {
    const reads: string[] = []
    let answerReads = () => {}
    const reading = new Promise<void>((resolve) => { answerReads = resolve })
    const ids = ['a', 'b', 'c', 'd', 'e']
    for (const id of ids) {
      previews[id] = preview(id)
      useCart().add(item(id))
      registerEndpoint(`/api/items/${id}`, async () => {
        reads.push(id)
        await reading
        throw createError({ statusCode: 404, data: { code: 'NOT_FOUND', message: 'Не найдено в Homebox' } })
      })
    }
    let finish = () => {}
    const wait = new Promise<void>((resolve) => { finish = resolve })
    registerEndpoint('/api/transfers', { method: 'POST', handler: async (event) => {
      const { opId, itemId } = await readBody(event)
      moves.push(itemId)
      if (itemId === 'b') await wait
      return { opId, status: 'done', source: { id: itemId, name: `Item ${itemId}` }, target: { location: shelf2 } }
    } })
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(500)
    await moveButton(page).trigger('click')
    await vi.waitFor(() => expect(moves).toEqual(['a', 'b']))
    answerReads()
    await settle(200)
    expect(reads).toEqual(['a', 'b', 'c'])
    expect(useCart().lines.value.map(line => line.item.id)).toEqual(['b', 'c', 'd', 'e'])
    expect(page.text()).not.toContain('в Homebox больше нет')
    finish()
    await vi.waitFor(() => expect(moves).toEqual(ids))
    await settle(200)
    expect(page.text()).not.toContain('в Homebox больше нет')
  })

  it('keeps a line whose answer was lost, even when its record is no longer found', async () => {
    let answerRead = () => {}
    const reading = new Promise<void>((resolve) => { answerRead = resolve })
    registerEndpoint('/api/items/a', async () => {
      await reading
      throw createError({ statusCode: 404, data: { code: 'NOT_FOUND', message: 'Не найдено в Homebox' } })
    })
    useCart().add(item('a'))
    const page = await mountSuspended(CartPage)
    await settle(0)
    useCart().lines.value[0]!.sent = { opId: 'op', itemId: 'a', targetLocationId: 'shelf2', quantity: 1, expectedQuantity: 1, expectedLocationId: 'shelf', mergeIntoId: null }
    answerRead()
    await settle(200)
    expect(useCart().has('a')).toBe(true)
    expect(page.text()).not.toContain('в Homebox больше нет')
  })

  it('checks what stayed against the shelf scanned during the move before it can be sent', async () => {
    let refuse = () => {}
    const wait = new Promise<void>((resolve) => { refuse = resolve })
    registerEndpoint('/api/transfers', { method: 'POST', handler: async (event) => {
      moves.push(await readBody(event))
      await wait
      throw createError({ statusCode: 409, data: { code: 'STALE', message: 'Количество изменилось' } })
    } })
    registerEndpoint('/api/items/lookup', event => ({ items: [], location: getQuery(event).code === 'SHELF1' ? { id: 'shelf', name: 'Полка 01' } : shelf2 }))
    useCart().add(item('b', 40))
    const page = await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(500)
    await moveButton(page).trigger('click')
    await vi.waitFor(() => expect(moves).toHaveLength(1))
    scan('SHELF1')
    await settle(300)
    // The cart is read again after the run; until then the answers are about the previous shelf.
    let answerRead = () => {}
    const reading = new Promise<void>((resolve) => { answerRead = resolve })
    registerEndpoint('/api/items/b', async () => {
      await reading
      return { ...item('b', 40), locationPath: [] }
    })
    refuse()
    await settle(200)
    expect(useCart().lines.value[0]!.sent).toBeUndefined()
    expect(moveButton(page).attributes('disabled')).toBeDefined()
    expect(page.text()).toContain('Проверяем по Homebox')
    answerRead()
    await settle(500)
    expect(moveButton(page).attributes('disabled')).toBeUndefined()
  })

  it('checks a line again when the item turns out to lie elsewhere', async () => {
    const asked: (string | null)[] = []
    registerEndpoint('/api/items/a', async () => {
      await new Promise(resolve => setTimeout(resolve, 700))
      return { ...item('a', 1, { location: { id: 'room', name: 'Помещение А' } }), locationPath: [] }
    })
    answerPreviews(({ expectedLocationId }) => {
      asked.push(expectedLocationId)
      return preview('a', { kind: 'whole' })
    })
    useCart().add(item('a'))
    await mountSuspended(CartPage)
    scan('SHELF2')
    await settle(1300)
    expect(asked).toEqual(['shelf', 'room'])
  })

  it('removes only the record that is gone, not another one with the same name', async () => {
    registerEndpoint('/api/items/a', () => {
      throw createError({ statusCode: 404, data: { code: 'NOT_FOUND', message: 'Не найдено' } })
    })
    registerEndpoint('/api/items/c', () => ({ ...item('c', 1, { name: 'Крокодилы' }), locationPath: [] }))
    useCart().add(item('a', 1, { name: 'Крокодилы' }))
    useCart().add(item('c', 1, { name: 'Крокодилы' }))
    const page = await mountSuspended(CartPage)
    await settle()
    expect(page.text()).toContain('в Homebox больше нет: Крокодилы')
    expect(useCart().lines.value.map(l => l.item.id)).toEqual(['c'])
  })
})

/** The terminal server behind a bad connection: it does the work, but its answers may not arrive. */
function losingServer() {
  const operations = new Map<string, TransferResult>()
  let held = Promise.resolve()
  /** Endpoints match by the exact address, so every operation gets its own. */
  const answerAbout = (opId: string) => registerEndpoint(`/api/transfers/${opId}`, () => {
    if (server.down) throw createError({ statusCode: 502 })
    if (server.accepting) throw createError({ statusCode: 409, data: { code: 'BUSY', message: 'Ещё проверяется' } })
    const result = operations.get(opId)
    if (!result) throw createError({ statusCode: 404, data: { code: 'NOT_FOUND', message: 'Операция не найдена' } })
    return result
  })
  const server = {
    /** The next answers to a transfer are lost after it was made. */
    loseAnswers: 0,
    /** The next transfers do not reach the server at all. */
    dropRequests: 0,
    /** Questions about operations get no answer either. */
    down: false,
    /** The server is still reading from Homebox and cannot say yet whether it takes the operation. */
    accepting: false,
    /** Moves of these items are refused, and nothing is done. */
    refuse: {} as Record<string, [status: number, code: string, message: string]>,
    /** The move is made, but the server fails afterwards. */
    failAfter: false,
    /** Moves are not answered until the returned function is called. */
    hold() {
      let release!: () => void
      held = new Promise((resolve) => {
        release = resolve
      })
      return release
    },
    posts: [] as TransferInput[],
    accept(body: TransferInput) {
      const result = { opId: body.opId, status: 'done', kind: 'split', quantity: body.quantity, source: { id: body.itemId, name: `Item ${body.itemId}` }, target: { location: { id: 'shelf2', name: 'Полка 02' }, assetId: '' }, sourceRemoved: false, actor: staff, createdAt: '', message: null } as unknown as TransferResult
      operations.set(body.opId, result)
      answerAbout(body.opId)
      return result
    },
  }
  registerEndpoint('/api/transfers', { method: 'POST', handler: async (event) => {
    const body = await readBody(event) as TransferInput
    server.posts.push(body)
    answerAbout(body.opId)
    await held
    if (server.dropRequests-- > 0) throw createError({ statusCode: 502 })
    const refusal = server.refuse[body.itemId]
    if (refusal) throw createError({ statusCode: refusal[0], data: { code: refusal[1], message: refusal[2] } })
    const result = operations.get(body.opId) ?? server.accept(body)
    if (server.failAfter) throw createError({ statusCode: 500, data: { code: 'INTERNAL', message: 'Внутренняя ошибка сервера' } })
    if (server.loseAnswers-- > 0) throw createError({ statusCode: 502 })
    return result
  } })
  return server
}

describe('move page', () => {
  let posted: Record<string, unknown>[]
  beforeEach(() => {
    signInAs(staff)
    useCart().clear()
    posted = []
    registerEndpoint('/api/items/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', () => ({ ...item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 30, { name: 'Крокодилы' }), locationPath: [{ id: 'wh1', name: 'Склад 1' }, { id: 'shelf', name: 'Полка 01' }] }))
    registerEndpoint('/api/locations/tree', () => tree)
    registerEndpoint('/api/transfers/preview', { method: 'POST', handler: async (event) => {
      const body = await readBody(event)
      return { kind: 'split', quantity: body.quantity, mergeCandidates: [], suggestedMergeIntoId: null }
    } })
    registerEndpoint('/api/transfers', { method: 'POST', handler: async (event) => {
      const body = await readBody(event)
      posted.push(body)
      if (posted.length === 1) throw createError({ statusCode: 409, data: { code: 'STALE', message: 'Количество изменилось: в Homebox сейчас 20 шт.' } })
      return { opId: body.opId, status: 'done' }
    } })
  })

  it('confirms the exact outcome, reports a stale card and retries as a new operation', async () => {
    const page = await mountSuspended(MovePage, { route: '/item/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/move?to=shelf2' })
    await settle()
    expect(page.text()).toContain('Появится новая запись')
    const confirm = page.findAll('button').find(b => b.text().includes('Подтвердить'))!
    await confirm.trigger('click')
    await settle()
    expect(page.text()).toContain('Количество изменилось: в Homebox сейчас 20 шт.')
    await confirm.trigger('click')
    await settle()
    expect(posted).toHaveLength(2)
    expect(posted[0]).toMatchObject({ targetLocationId: 'shelf2', quantity: 1, expectedQuantity: 30, expectedLocationId: 'shelf' })
    // A definite rejection changed nothing, so the retry must not reuse the operation id.
    expect(posted[1]!.opId).not.toBe(posted[0]!.opId)
  })

  const button = (page: Awaited<ReturnType<typeof mountSuspended>>, text: string) => page.findAll('button').find((b: { text: () => string }) => b.text().includes(text))!
  async function openMove() {
    const page = await mountSuspended(MovePage, { route: '/item/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/move?to=shelf2' })
    await settle(500)
    return page
  }

  it('shows the result of a move whose answer was lost', async () => {
    const server = losingServer()
    server.loseAnswers = 1
    const page = await openMove()
    await button(page, 'Подтвердить').trigger('click')
    await settle()
    expect(useRouter().currentRoute.value.path).toBe(`/result/${server.posts[0]!.opId}`)
    expect(server.posts).toHaveLength(1)
  })

  it('checks a lost move by itself and repeats only what the server never got, as the same operation', async () => {
    const server = losingServer()
    server.dropRequests = 1
    server.down = true
    const page = await openMove()
    await button(page, 'Подтвердить').trigger('click')
    await settle()
    expect(page.text()).toContain('Проверяем, выполнено ли')
    expect(button(page, 'Проверяем…').attributes('disabled')).toBeDefined()
    expect(page.find('section[aria-labelledby="where-heading"]').attributes('inert')).toBeDefined()
    server.down = false
    await settle(3200)
    await button(page, 'Повторить').trigger('click')
    await settle()
    expect(server.posts).toHaveLength(2)
    expect(server.posts[1]).toEqual(server.posts[0])
    expect(useRouter().currentRoute.value.path).toBe(`/result/${server.posts[0]!.opId}`)
  }, 10_000)
})

describe('move page left while a move is under way', () => {
  const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  let server: ReturnType<typeof losingServer>
  beforeEach(() => {
    signInAs(staff)
    useCart().clear()
    registerEndpoint(`/api/items/${ITEM}`, () => ({ ...item(ITEM, 30, { name: 'Крокодилы' }), locationPath: [] }))
    registerEndpoint('/api/locations/tree', () => tree)
    registerEndpoint('/api/transfers/preview', { method: 'POST', handler: async () => ({ kind: 'split', quantity: 1, mergeCandidates: [], suggestedMergeIntoId: null }) })
    server = losingServer()
  })
  const path = () => useRouter().currentRoute.value.path
  async function confirm() {
    const page = await mountSuspended(MovePage, { route: `/item/${ITEM}/move?to=shelf2` })
    await settle(500)
    await page.findAll('button').find((b: { text: () => string }) => b.text().includes('Подтвердить'))!.trigger('click')
    await vi.waitFor(() => expect(server.posts).toHaveLength(1))
    return page
  }

  it('remembers the move after a reload, asks about it first and shows the result', async () => {
    server.down = true
    server.loseAnswers = 1
    const page = await confirm()
    await settle()
    page.unmount()
    const again = await mountSuspended(MovePage, { route: `/item/${ITEM}/move` })
    await settle()
    expect(again.text()).toContain('Проверяем, выполнено ли')
    expect(again.text()).toContain('1 шт. → «Полка 02»')
    server.down = false
    await settle(3200)
    expect(path()).toBe(`/result/${server.posts[0]!.opId}`)
    expect(server.posts).toHaveLength(1)
    expect(useCart().count.value).toBe(0)
  }, 10_000)

  it('opens no result over another screen; the cart tells how it ended', async () => {
    const release = server.hold()
    const page = await confirm()
    page.unmount()
    await useRouter().push('/')
    release()
    await settle()
    expect(path()).toBe('/')
    const cart = await mountSuspended(CartPage)
    await settle()
    expect(cart.text()).toContain('Перемещено: 1')
    expect(useCart().count.value).toBe(0)
  })

  it('leaves the line that was already waiting in the cart', async () => {
    useCart().add(item(ITEM, 30))
    useCart().lines.value[0]!.quantity = 5
    await confirm()
    await settle()
    expect(path()).toBe(`/result/${server.posts[0]!.opId}`)
    expect(useCart().lines.value.map(l => [l.quantity, l.sent])).toEqual([[5, undefined]])
  })

  it('checks again by itself once the earlier move of the record is over, with fresh numbers', async () => {
    let busy = true
    const asked: TransferInput[] = []
    registerEndpoint(`/api/items/${ITEM}`, () => ({ ...item(ITEM, busy ? 30 : 20), locationPath: [] }))
    registerEndpoint('/api/transfers/preview', { method: 'POST', handler: async (event) => {
      asked.push(await readBody(event))
      if (busy) throw createError({ statusCode: 409, data: { code: 'BUSY', message: 'Предыдущее перемещение ещё не закончено' } })
      return { kind: 'split', quantity: 1, mergeCandidates: [], suggestedMergeIntoId: null }
    } })
    const page = await mountSuspended(MovePage, { route: `/item/${ITEM}/move?to=shelf2` })
    await settle(500)
    const button = page.findAll('button').find((b: { text: () => string }) => b.text().includes('Подтвердить'))!
    expect(button.attributes('disabled')).toBeDefined()
    busy = false
    await settle(3500)
    expect(button.attributes('disabled')).toBeUndefined()
    expect(asked.at(-1)).toMatchObject({ expectedQuantity: 20 })
  }, 10_000)
})

describe('move page choices', () => {
  const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  let posted: Record<string, unknown>[]
  beforeEach(() => {
    signInAs(staff)
    useCart().clear()
    posted = []
    localStorage.setItem('hbt:recent-locations', JSON.stringify([{ id: 'shelf2', name: 'Полка 02', path: 'Склад 2 / Полка 02' }]))
    registerEndpoint(`/api/items/${ITEM}`, () => ({ ...item(ITEM, 30, { name: 'Крокодилы' }), locationPath: [] }))
    registerEndpoint('/api/locations/tree', () => tree)
    registerEndpoint('/api/items/lookup', (event) => {
      const code = String(getQuery(event).code)
      if (code === 'SHELF2') return { items: [], location: { id: 'shelf2', name: 'Полка 02' } }
      if (code === 'HERE') return { items: [], location: { id: 'shelf', name: 'Полка 01' } }
      if (code === 'OTHER') return { items: [item('other')], location: null }
      return { items: [], location: null }
    })
    registerEndpoint('/api/transfers/preview', { method: 'POST', handler: async (event) => {
      const body = await readBody(event)
      return {
        kind: 'merge', quantity: body.quantity, suggestedMergeIntoId: null,
        mergeCandidates: [item('m1', 35, { name: 'Крокодилы', assetId: '000-017' }), item('m2', 5, { name: 'Крокодилы', assetId: '000-028' })],
      }
    } })
    registerEndpoint('/api/transfers', { method: 'POST', handler: async (event) => {
      const body = await readBody(event)
      posted.push(body)
      return { opId: body.opId, status: 'done' }
    } })
  })

  it('takes the target from a scan or a recent place, never the current shelf', async () => {
    const page = await mountSuspended(MovePage, { route: `/item/${ITEM}/move` })
    await settle()
    scan('HERE')
    await settle()
    expect(page.text()).toContain('уже лежит в «Полка 01»')
    await page.findAll('button').find((b: { text: () => string }) => b.text().includes('Склад 2Полка 02'))!.trigger('click')
    await settle()
    expect(page.text()).toContain('На полке уже есть такой товар')
    scan('OTHER')
    await settle()
    expect(useRouter().currentRoute.value.path).toBe('/item/other')
  })

  it.each([
    ['a shelf', { items: [], location: { id: 'room', name: 'Комната' } }],
    ['an item', { items: [item('other')], location: null }],
  ])('keeps the shelf scanned last when %s scanned before it is answered later', async (_, late) => {
    const release = slowLookup('FIRST', { FIRST: late, SHELF2: { items: [], location: { id: 'shelf2', name: 'Полка 02' } } })
    const targets: string[] = []
    registerEndpoint('/api/transfers/preview', { method: 'POST', handler: async (event) => {
      targets.push((await readBody(event)).targetLocationId)
      return { kind: 'split', quantity: 1, suggestedMergeIntoId: null, mergeCandidates: [] }
    } })
    await mountSuspended(MovePage, { route: `/item/${ITEM}/move` })
    await settle()
    const path = useRouter().currentRoute.value.path
    scan('FIRST')
    scan('SHELF2')
    await settle(500)
    release()
    await settle(500)
    expect(new Set(targets)).toEqual(new Set(['shelf2']))
    expect(useRouter().currentRoute.value.path).toBe(path)
  })

  it('waits for the choice between several matching records, then merges into it', async () => {
    const page = await mountSuspended(MovePage, { route: `/item/${ITEM}/move?to=shelf2` })
    await settle()
    const confirm = page.findAll('button').find((b: { text: () => string }) => b.text().includes('Подтвердить'))!
    expect(page.text()).toContain('Выберите запись на полке')
    expect(confirm.attributes('disabled')).toBeDefined()
    await page.find('[aria-label="Больше"]').trigger('click')
    await settle()
    await page.findAll('[role="radio"]').find((b: { text: () => string }) => b.text().includes('000-028'))!.trigger('click')
    expect(page.text()).toContain('5 → 7 шт.')
    expect(page.text()).toContain('Здесь останется 28 шт.')
    await confirm.trigger('click')
    await settle()
    expect(posted).toEqual([expect.objectContaining({ mergeIntoId: 'm2', quantity: 2, targetLocationId: 'shelf2' })])
    expect(useRouter().currentRoute.value.path).toBe(`/result/${posted[0]!.opId}`)
  })

  it('takes a fractional quantity as a whole, without offering a part', async () => {
    registerEndpoint(`/api/items/${ITEM}`, () => ({ ...item(ITEM, 2.5), locationPath: [] }))
    registerEndpoint('/api/transfers/preview', { method: 'POST', handler: async event =>
      ({ kind: 'whole', quantity: (await readBody(event)).quantity, suggestedMergeIntoId: null, mergeCandidates: [] }) })
    const page = await mountSuspended(MovePage, { route: `/item/${ITEM}/move?to=shelf2` })
    await settle(500)
    expect(page.find('[aria-label="Больше"]').exists()).toBe(false)
    await page.findAll('button').find((b: { text: () => string }) => b.text().includes('Подтвердить'))!.trigger('click')
    await settle()
    expect(posted).toEqual([expect.objectContaining({ quantity: 2.5, expectedQuantity: 2.5 })])
  })

  it('can write the quantity as a separate record instead', async () => {
    const page = await mountSuspended(MovePage, { route: `/item/${ITEM}/move?to=shelf2` })
    await settle()
    await page.findAll('[role="radio"]').find((b: { text: () => string }) => b.text().includes('Записать отдельной строкой'))!.trigger('click')
    expect(page.text()).toContain('Появится новая запись')
    await page.findAll('button').find((b: { text: () => string }) => b.text().includes('Подтвердить'))!.trigger('click')
    await settle()
    expect(posted[0]).toMatchObject({ mergeIntoId: null })
  })
})

