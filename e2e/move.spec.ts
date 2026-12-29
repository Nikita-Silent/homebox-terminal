import { apiSignIn, expect, label, scan, signIn, STAFF, test } from './fixtures'

test.describe('moving equipment', () => {
  test('scan a unit, scan the shelf, confirm: the whole record moves', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const router = await hb.item(uniq('Роутер'), from.id, 1)

    await signIn(page)
    await scan(page, router.assetId)
    await expect(page).toHaveURL(new RegExp(`/item/${router.id}$`))
    await expect(page.getByText('Поштучный учёт')).toBeVisible()

    await scan(page, label.location(to.id))
    await expect(page).toHaveURL(new RegExp(`/item/${router.id}/move\\?to=${to.id}$`))
    await expect(page.getByText('Запись переедет целиком.')).toBeVisible()
    await page.getByRole('button', { name: 'Подтвердить' }).click()

    await expect(page.getByRole('main').getByRole('status').first()).toContainText('Перемещено')
    await expect(page.getByText('Сотрудник: Иван Петров')).toBeVisible()
    expect((await hb.get(router.id)).parent?.id).toBe(to.id)
  })

  test('part of a quantity becomes a new record with its own UID', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const ties = await hb.item(uniq('Стяжки'), from.id, 10)

    await signIn(page, undefined, `/item/${ties.id}/move?to=${to.id}`)
    await page.getByRole('button', { name: 'Больше' }).click()
    await page.getByRole('button', { name: 'Больше' }).click()
    await expect(page.getByText('Появится новая запись.')).toBeVisible()
    await page.getByRole('button', { name: 'Подтвердить' }).click()
    await expect(page.getByText('осталось 7 шт.')).toBeVisible()

    expect((await hb.get(ties.id)).quantity).toBe(7)
    const arrived = await hb.itemsIn(to.id)
    expect(arrived.map(i => [i.name, i.quantity])).toEqual([[ties.name, 3]])
    expect(arrived[0]!.assetId).not.toBe(ties.assetId)
  })

  test('quantity is added to the same product already on the shelf', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const name = uniq('Крокодилы')
    const clips = await hb.item(name, from.id, 50)
    const there = await hb.item(name, to.id, 35)

    await signIn(page, undefined, `/item/${clips.id}/move?to=${to.id}`)
    await page.getByLabel('Количество, из 50').fill('20')
    await expect(page.getByText(`Добавится к «${name}»`)).toBeVisible()
    await expect(page.getByText('На полке станет 35 → 55 шт.', { exact: false })).toBeVisible()
    await page.getByRole('button', { name: 'Подтвердить' }).click()
    await expect(page).toHaveURL(/\/result\//)
    await expect(page.getByRole('main').getByRole('status').first()).toContainText('Перемещено')
    await expect(page.getByText(`UID ${there.assetId}`)).toBeVisible()

    expect((await hb.get(clips.id)).quantity).toBe(30)
    expect((await hb.get(there.id)).quantity).toBe(55)
  })

  test('a card that changed in Homebox meanwhile is refused with the new number', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const cable = await hb.item(uniq('Кабель'), from.id, 10)

    await signIn(page, undefined, `/item/${cable.id}/move?to=${to.id}`)
    await expect(page.getByText('Появится новая запись.')).toBeVisible()
    await hb.request('PATCH', `/entities/${cable.id}`, { id: cable.id, quantity: 4 })
    await page.getByRole('button', { name: 'Подтвердить' }).click()
    await expect(page.getByRole('alert')).toContainText('в Homebox сейчас 4 шт.')
    expect(await hb.itemsIn(to.id)).toEqual([])
  })
  test('a move whose answer was cut off is shown as done, not made again', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const ties = await hb.item(uniq('Стяжки'), from.id, 10)

    await signIn(page, undefined, `/item/${ties.id}/move?to=${to.id}`)
    await expect(page.getByText('Появится новая запись.')).toBeVisible()
    await page.route('**/api/transfers', async (route) => {
      await route.fetch()
      await route.abort('connectionreset')
    })
    await page.getByRole('button', { name: 'Подтвердить' }).click()
    await expect(page.getByText('осталось 9 шт.')).toBeVisible()
    expect((await hb.get(ties.id)).quantity).toBe(9)
  })

  test('a move with a lost answer is remembered after a reload and on other screens', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const ties = await hb.item(uniq('Стяжки'), from.id, 10)
    const other = await hb.item(uniq('Кабель'), from.id, 5)

    await signIn(page, undefined, `/item/${ties.id}/move?to=${to.id}`)
    await expect(page.getByText('Появится новая запись.')).toBeVisible()
    let down = true
    await page.route('**/api/transfers', async (route) => {
      await route.fetch()
      await route.fulfill({ status: 502 })
    })
    await page.route('**/api/transfers/*-*', route => down ? route.fulfill({ status: 502 }) : route.fallback())
    await page.getByRole('button', { name: 'Подтвердить' }).click()
    await expect(page.getByText('Проверяем, выполнено ли')).toBeVisible()
    await page.reload()
    await expect(page.getByText('Проверяем, выполнено ли')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Проверяем…' })).toBeDisabled()

    await scan(page, label.item(other.id))
    await expect(page).toHaveURL(new RegExp(`/item/${other.id}$`))
    down = false
    await page.getByRole('link', { name: 'Корзина: 1' }).click()
    await expect(page.getByText('Перемещено: 1')).toBeVisible()
    expect((await hb.get(ties.id)).quantity).toBe(9)
    expect((await hb.itemsIn(to.id)).map(i => i.quantity)).toEqual([1])
  })

  test('a box with items inside moves only as a whole', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const name = uniq('Ящик')
    const box = await hb.item(name, from.id, 3)
    await hb.item(name, to.id, 2)
    const drill = await hb.item(uniq('Дрель'), box.id, 1)

    await signIn(page, undefined, `/item/${box.id}/move?to=${to.id}`)
    await expect(page.getByRole('alert')).toContainText('можно переместить только целиком')
    await page.getByLabel('Количество, из 3').fill('3')
    await expect(page.getByText('Запись переедет целиком.')).toBeVisible()
    await page.getByRole('button', { name: 'Подтвердить' }).click()
    await expect(page).toHaveURL(/\/result\//)
    await expect(page.getByRole('main').getByRole('status').first()).toContainText('Перемещено')
    expect((await hb.get(box.id)).parent?.id).toBe(to.id)
    expect((await hb.get(drill.id)).parent?.id).toBe(box.id)
  })

  test('eight splits at once all succeed, each copy with its own UID', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const items = []
    for (let i = 0; i < 8; i++) items.push(await hb.item(uniq(`Кабель ${i}`), from.id, 10))
    await apiSignIn(page.request, STAFF)
    const results = await Promise.all(items.map(async (item) => {
      const response = await page.request.post('/api/transfers', { data: {
        opId: crypto.randomUUID(), itemId: item.id, targetLocationId: to.id, quantity: 1,
        expectedQuantity: 10, expectedLocationId: from.id, mergeIntoId: null,
      } })
      return (await response.json() as { status: string }).status
    }))
    expect(results).toEqual(Array.from({ length: 8 }, () => 'done'))
    expect(new Set((await hb.itemsIn(to.id)).map(i => i.assetId)).size).toBe(8)
  })
})
