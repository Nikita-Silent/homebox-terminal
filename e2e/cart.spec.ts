import { ADMIN } from './env'
import { expect, label, scan, signIn, test } from './fixtures'

test('the cart moves several items to one shelf in one go and the journal shows each move', async ({ page, hb, uniq }) => {
  const from = await hb.location(uniq('Полка А'))
  const to = await hb.location(uniq('Полка Б'))
  const switchUnit = await hb.item(uniq('Коммутатор'), from.id, 1)
  const name = uniq('Крокодилы')
  const clips = await hb.item(name, from.id, 30)
  const there = await hb.item(name, to.id, 5)

  await signIn(page, undefined, '/cart')
  await expect(page.getByText('Корзина пуста')).toBeVisible()
  await scan(page, switchUnit.assetId)
  await scan(page, label.item(clips.id))
  await scan(page, switchUnit.assetId)
  await expect(page.getByText(`«${switchUnit.name}» уже в корзине`)).toBeVisible()
  await expect(page.getByRole('link', { name: 'Корзина: 2' })).toBeVisible()

  await page.getByRole('button', { name: new RegExp(`^Количество «${name}»`) }).click()
  await page.locator('article', { hasText: name }).getByRole('button', { name: 'Больше' }).click()
  await scan(page, label.location(to.id))
  await expect(page.getByText('Запись переедет целиком')).toBeVisible()
  await expect(page.getByText(`Добавится к записи UID ${there.assetId}: 5 → 7 шт.`)).toBeVisible()
  await expect(page.getByText('2 поз. · 3 шт.')).toBeVisible()

  await page.getByRole('button', { name: 'Переместить всё' }).click()
  await expect(page.getByText('Перемещено: 2')).toBeVisible()
  // Empty again: the rail keeps the cart, without a count.
  await expect(page.getByRole('link', { name: 'Корзина', exact: true })).toBeVisible()

  expect((await hb.get(switchUnit.id)).parent?.id).toBe(to.id)
  expect((await hb.get(clips.id)).quantity).toBe(28)
  expect((await hb.get(there.id)).quantity).toBe(7)

  // The report names the employee for both operations.
  await page.getByRole('button', { name: /Выйти/ }).click()
  await signIn(page, ADMIN, '/admin/journal?period=today')
  await page.getByPlaceholder('Оборудование, UID или место').fill(to.name)
  const rows = page.locator('a[href^="/result/"]')
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: 'Иван Петров' })).toHaveCount(2)
  await expect(page.getByText('Перемещено').locator('..')).toContainText('3')
})

test('a cart whose answer was lost moves once: the terminal finds out what happened', async ({ page, hb, uniq }) => {
  const from = await hb.location(uniq('Полка А'))
  const to = await hb.location(uniq('Полка Б'))
  const clips = await hb.item(uniq('Крокодилы'), from.id, 30)

  await signIn(page, undefined, '/cart')
  await scan(page, label.item(clips.id))
  await scan(page, label.location(to.id))
  await expect(page.getByText('Появится новая запись')).toBeVisible()

  // The proxy answers 502 although the terminal did the work, and then the terminal cannot be reached.
  let down = true
  let sent = 0
  await page.route('**/api/transfers', async (route) => {
    sent++
    await route.fetch()
    await route.fulfill({ status: 502, body: '<html>Bad Gateway</html>' })
  })
  await page.route('**/api/transfers/*-*', route => down ? route.fulfill({ status: 502 }) : route.fallback())
  await page.getByRole('button', { name: 'Переместить всё' }).click()
  await expect(page.getByText('Проверяем, выполнено ли')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Проверяем…' })).toBeDisabled()

  // The line is remembered even if someone reloads the page.
  await page.reload()
  await expect(page.getByText('Проверяем, выполнено ли')).toBeVisible()
  down = false
  await expect(page.getByText('Перемещено: 1')).toBeVisible()
  expect(sent).toBe(1)
  expect((await hb.get(clips.id)).quantity).toBe(29)
  expect((await hb.itemsIn(to.id)).map(i => i.quantity)).toEqual([1])
})

test('a cart left by its employee stops: the next one sends nothing in their name', async ({ page, hb, uniq }) => {
  const from = await hb.location(uniq('Полка А'))
  const to = await hb.location(uniq('Полка Б'))
  const first = await hb.item(uniq('Крокодилы'), from.id, 30)
  const second = await hb.item(uniq('Стяжки'), from.id, 10)

  await signIn(page, undefined, '/cart')
  await scan(page, label.item(first.id))
  await scan(page, label.item(second.id))
  await scan(page, label.location(to.id))
  await expect(page.getByText('Появится новая запись')).toHaveCount(2)

  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let sent = 0
  await page.route('**/api/transfers', async (route) => {
    sent++
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  })
  await page.getByRole('button', { name: 'Переместить всё' }).click()
  await expect.poll(() => sent).toBe(1)
  await page.getByRole('button', { name: /Выйти/ }).click()
  await signIn(page, ADMIN, null)
  const answered = page.waitForResponse('**/api/transfers')
  release()
  await answered
  await page.getByRole('link', { name: /^Корзина/ }).click()
  await expect(page.getByText('Корзина пуста')).toBeVisible()
  expect(sent).toBe(1)

  // The first employee learns how it ended; the line that was not sent is still there.
  await page.getByRole('button', { name: /Выйти/ }).click()
  await signIn(page, undefined, '/cart')
  await expect(page.getByText('Перемещено: 1')).toBeVisible()
  await expect(page.locator('article')).toHaveCount(1)
  expect((await hb.get(first.id)).quantity).toBe(29)
  expect((await hb.get(second.id)).quantity).toBe(10)
})
