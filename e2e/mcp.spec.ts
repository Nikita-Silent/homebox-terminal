// Reading and moving through the official client, against the real Homebox.
// TLS belongs to the reverse proxy, so the tests only send the header it would set.
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { ADMIN, E2E_DIR, state, TERMINAL_URL } from './env'
import { apiSignIn, expect, signIn, STAFF, test } from './fixtures'
import { startTerminal } from './global-setup'
import { HOMEBOX_URL } from './homebox'

const HTTPS = { 'x-forwarded-proto': 'https' }

function tokenCommand(...args: string[]) {
  return execFileSync(process.execPath, ['scripts/mcp-token.mjs', ...args], {
    env: { NUXT_JOURNAL_PATH: `${E2E_DIR}/journal.sqlite` }, encoding: 'utf8',
  }).trim()
}

async function connect(token: string) {
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${TERMINAL_URL}/mcp`), {
    requestInit: { headers: { ...HTTPS, authorization: `Bearer ${token}` } },
  }))
  return client
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as { text: string }[])[0]!.text
  expect(text).not.toContain(state().token)
  return { isError: result.isError ?? false, data: JSON.parse(text) }
}

test.describe('MCP', () => {
  test('reads the warehouse with all five tools, until the token is revoked', async ({ hb, uniq }) => {
    const warehouse = await hb.location(uniq('Склад MCP'))
    const shelf = await hb.location(uniq('Полка MCP'), warehouse.id)
    const name = uniq('Осциллограф')
    const item = await hb.item(name, shelf.id, 3)
    const tag = await hb.request<{ id: string, name: string }>('POST', '/tags', { name: uniq('Поверка') })
    const full = await hb.request<Record<string, unknown>>('GET', `/entities/${item.id}`)
    await hb.request('PUT', `/entities/${item.id}`, {
      ...full, parentId: shelf.id, entityTypeId: (full.entityType as { id: string }).id, tagIds: [tag.id], notes: 'Щупы в коробке', purchasePrice: 98765,
      fields: [
        { name: 'Инв. №', type: 'text', textValue: 'A-42' },
        { name: 'Каналов', type: 'number', numberValue: 4 },
        { name: 'Исправен', type: 'boolean', booleanValue: true },
      ],
    })

    const token = tokenCommand('issue', STAFF.name, 'e2e')
    const client = await connect(token)
    const { tools } = await client.listTools()
    expect(tools.map(t => t.name).sort()).toEqual(['get_item', 'get_location', 'get_location_tree', 'list_tags', 'search_items'])

    const found = await call(client, 'search_items', { query: name })
    expect(found.data).toMatchObject({ total: 1, items: [{ id: item.id, name, quantity: 3, location: { id: shelf.id } }] })
    const byUid = await call(client, 'search_items', { query: item.assetId })
    expect(byUid.data.items[0].id).toBe(item.id)

    const card = await call(client, 'get_item', { itemId: item.id })
    expect(card.data).toMatchObject({
      name, notes: 'Щупы в коробке', tags: [{ id: tag.id, name: tag.name }],
      locationPath: [{ id: warehouse.id }, { id: shelf.id }],
    })
    expect(card.data.fields).toEqual(expect.arrayContaining([
      { name: 'Инв. №', value: 'A-42' }, { name: 'Каналов', value: 4 }, { name: 'Исправен', value: true },
    ]))
    expect(JSON.stringify(card.data)).not.toContain('98765')

    const tree = await call(client, 'get_location_tree')
    expect(tree.data).toContainEqual({ id: warehouse.id, name: warehouse.name, children: [{ id: shelf.id, name: shelf.name, children: [] }] })
    const contents = await call(client, 'get_location', { locationId: shelf.id })
    expect(contents.data).toMatchObject({ location: { id: shelf.id }, path: [{ id: warehouse.id }, { id: shelf.id }], items: [{ id: item.id }] })
    expect((await call(client, 'list_tags')).data).toContainEqual({ id: tag.id, name: tag.name })

    // Archived in Homebox: gone for MCP.
    const again = await hb.request<Record<string, unknown>>('GET', `/entities/${item.id}`)
    await hb.request('PUT', `/entities/${item.id}`, { ...again, parentId: shelf.id, entityTypeId: (again.entityType as { id: string }).id, archived: true })
    expect((await call(client, 'search_items', { query: name })).data.items).toEqual([])
    expect(await call(client, 'get_item', { itemId: item.id })).toMatchObject({ isError: true, data: { code: 'NOT_FOUND' } })
    expect((await call(client, 'get_location', { locationId: shelf.id })).data.items).toEqual([])
    const archivedShelf = await hb.request<Record<string, unknown>>('GET', `/entities/${shelf.id}`)
    await hb.request('PUT', `/entities/${shelf.id}`, {
      ...archivedShelf, parentId: warehouse.id, entityTypeId: (archivedShelf.entityType as { id: string }).id, tagIds: [], archived: true,
    })
    expect((await call(client, 'get_location', { locationId: warehouse.id })).data.sublocations).toEqual([])
    expect(await call(client, 'get_location', { locationId: shelf.id })).toMatchObject({ isError: true, data: { code: 'NOT_FOUND' } })

    tokenCommand('revoke', tokenCommand('list').split('\n').find(line => line.includes('\te2e\t'))!.split('\t')[0]!)
    await expect(call(client, 'list_tags')).rejects.toThrow('Нужен действующий токен')
    await client.close()
  })

  const moving = (name: string) => tokenCommand('issue', '--transfer', STAFF.name, name)
  const newOpId = async (client: Client) => (await call(client, 'start_operation')).data.opId as string

  test('moves a part, adds to a record and moves the rest whole', async ({ hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const name = uniq('Крокодилы')
    const item = await hb.item(name, from.id, 10)
    const client = await connect(moving('e2e-move'))
    expect((await client.listTools()).tools).toHaveLength(9)
    const step = (quantity: number, expectedQuantity: number) =>
      ({ itemId: item.id, targetLocationId: to.id, quantity, expectedQuantity, expectedLocationId: from.id })

    expect((await call(client, 'preview_transfer', step(4, 10))).data).toMatchObject({ kind: 'split', mergeCandidates: [] })
    const input = { ...step(4, 10), opId: await newOpId(client), mergeIntoId: null }
    const split = await call(client, 'transfer_item', input)
    expect(split.data).toMatchObject({ status: 'done', kind: 'split', message: null, source: { quantity: 6 }, target: { quantity: 4 } })
    expect(split.data.target.assetId).not.toBe(item.assetId)
    // The answer is lost: the same call again, and the question about it.
    expect((await call(client, 'transfer_item', input)).data).toEqual(split.data)
    expect((await call(client, 'get_operation', { opId: input.opId })).data).toEqual(split.data)

    const target = split.data.target.id as string
    expect((await call(client, 'preview_transfer', step(1, 6))).data).toMatchObject({ kind: 'merge', suggestedMergeIntoId: target })
    expect((await call(client, 'transfer_item', { ...step(1, 6), opId: await newOpId(client), mergeIntoId: target })).data)
      .toMatchObject({ status: 'done', kind: 'merge', target: { id: target, quantity: 5 } })

    expect((await call(client, 'preview_transfer', step(5, 5))).data).toMatchObject({ kind: 'whole', mergeCandidates: [], suggestedMergeIntoId: null })
    expect(await call(client, 'transfer_item', { ...step(5, 5), opId: await newOpId(client), mergeIntoId: target }))
      .toMatchObject({ isError: true, data: { code: 'VALIDATION' } })
    expect((await call(client, 'transfer_item', { ...step(5, 5), opId: await newOpId(client), mergeIntoId: null })).data)
      .toMatchObject({ status: 'done', kind: 'whole', source: { id: item.id } })
    expect(await hb.itemsIn(from.id)).toEqual([])
    expect((await hb.itemsIn(to.id)).map(i => [i.name, i.quantity])).toEqual([[name, 5], [name, 5]])
    await client.close()
  })

  test('ten splits at once all succeed, each copy with its own UID', async ({ hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const items = []
    for (let i = 0; i < 10; i++) items.push(await hb.item(uniq(`Кабель ${i}`), from.id, 10))
    const client = await connect(moving('e2e-ten'))
    const results = await Promise.all(items.map(async item => (await call(client, 'transfer_item', {
      opId: await newOpId(client), itemId: item.id, targetLocationId: to.id, quantity: 1, expectedQuantity: 10, expectedLocationId: from.id, mergeIntoId: null,
    })).data))
    expect(results.map(r => [r.status, r.message])).toEqual(Array.from({ length: 10 }, () => ['done', null]))
    const copies = await hb.itemsIn(to.id)
    expect(copies).toHaveLength(10)
    expect(new Set(copies.map(i => i.assetId)).size).toBe(10)
    await client.close()
  })

  test('finishes a split after the terminal is killed in the middle of the copy', async ({ hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const name = uniq('Прожектор')
    const item = await hb.item(name, from.id, 10)
    const opId = crypto.randomUUID()
    const input = { opId, itemId: item.id, targetLocationId: to.id, quantity: 3, expectedQuantity: 10, expectedLocationId: from.id, mergeIntoId: null }

    // Between the terminal and Homebox: the copy is made, and the terminal is killed instead of getting the answer.
    const proxy = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const answer = await fetch(`${HOMEBOX_URL}${request.url}`, {
        method: request.method,
        headers: { 'authorization': request.headers.authorization ?? '', 'content-type': 'application/json' },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      })
      const body = await answer.text()
      if (request.url!.endsWith('/duplicate')) {
        expect(answer.ok).toBe(true)
        process.kill(state().terminalPid, 'SIGKILL')
        return
      }
      response.writeHead(answer.status, { 'content-type': 'application/json' }).end(body)
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    const token = moving('e2e-kill')
    process.kill(state().terminalPid, 'SIGKILL')
    await startTerminal(state().token, `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`)
    await expect(connect(token).then(client => call(client, 'transfer_item', input))).rejects.toThrow('fetch failed')
    proxy.closeAllConnections()
    proxy.close()
    const marked = async () => (await hb.request<{ items: unknown[] | null }>('GET', `/entities?includeArchived=true&q=${encodeURIComponent(`hbt:${opId}`)}`)).items ?? []
    expect(await marked()).toHaveLength(1)

    await startTerminal(state().token)
    const again = await connect(token)
    await expect.poll(async () => (await call(again, 'get_operation', { opId })).data.status, { timeout: 40_000, intervals: [1000] }).toBe('done')
    expect((await call(again, 'transfer_item', input)).data).toMatchObject({ status: 'done', source: { quantity: 7 }, target: { quantity: 3 } })
    expect((await hb.itemsIn(from.id)).map(i => [i.name, i.quantity])).toEqual([[name, 7]])
    expect((await hb.itemsIn(to.id)).map(i => [i.name, i.quantity])).toEqual([[name, 3]])
    expect(await marked()).toEqual([])
    await again.close()
  })

  test('shows in the journal which moves came through MCP', async ({ page, hb, uniq }) => {
    const from = await hb.location(uniq('Полка А'))
    const to = await hb.location(uniq('Полка Б'))
    const name = uniq('Паяльник')
    const client = await connect(moving('Claude Code, ноутбук'))
    for (const via of ['mcp', 'terminal'] as const) {
      const item = await hb.item(`${name} ${via}`, from.id)
      const input = { itemId: item.id, targetLocationId: to.id, quantity: 1, expectedQuantity: 1, expectedLocationId: from.id, mergeIntoId: null }
      if (via === 'mcp') {
        expect((await call(client, 'transfer_item', { ...input, opId: await newOpId(client) })).data.status).toBe('done')
      }
      else {
        await apiSignIn(page.request, STAFF)
        expect((await page.request.post('/api/transfers', { data: { ...input, opId: crypto.randomUUID() } })).ok()).toBe(true)
      }
    }
    await client.close()
    await page.request.post('/api/auth/logout', { data: {} })
    await signIn(page, ADMIN, '/admin/journal')
    const entry = (via: string) => page.getByRole('link').filter({ hasText: `${name} ${via}` })
    await expect(entry('mcp')).toContainText(STAFF.name)
    await expect(entry('mcp')).toContainText('MCP')
    await expect(entry('mcp')).toContainText('Claude Code, ноутбук')
    await expect(entry('terminal')).toContainText(STAFF.name)
    await expect(entry('terminal')).not.toContainText('MCP')
  })

  test('refuses what the spec refuses in the real server', async ({ request }) => {
    const token = tokenCommand('issue', STAFF.name, 'e2e-guards')
    const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const post = async (headers: Record<string, string>, data = list) => (await request.post('/mcp', {
      headers: { ...HTTPS, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream', 'authorization': `Bearer ${token}`, ...headers }, data,
    })).status()
    expect(await post({})).toBe(200)
    expect(await post({ 'x-forwarded-proto': 'http' })).toBe(403)
    expect(await post({ host: 'rebind.evil.example' })).toBe(403)
    expect(await post({ origin: 'https://evil.example' })).toBe(403)
    expect(await post({}, `{"pad":"${'x'.repeat(65 * 1024)}"}`)).toBe(413)

    const anonymous = await request.get('/mcp', { headers: HTTPS })
    expect(anonymous.status()).toBe(401)
    expect(anonymous.headers()['www-authenticate']).toBe('Bearer')
    expect((await request.get('/api/items/all', { headers: { authorization: `Bearer ${token}` } })).status()).toBe(401)
    expect((await request.get('/.well-known/oauth-protected-resource/mcp')).status()).toBe(404)

    // A large body without a declared length: refused, and the terminal lives on.
    // The connection is closed while the body is still being written, so the client may see that instead of the answer.
    const chunked = await fetch(`${TERMINAL_URL}/mcp`, {
      method: 'POST',
      headers: { ...HTTPS, 'content-type': 'application/json', 'authorization': `Bearer ${token}` },
      body: new ReadableStream({
        start(controller) {
          for (let i = 0; i < 64; i++) controller.enqueue(new Uint8Array(16 * 1024).fill(120))
          controller.close()
        },
      }),
      duplex: 'half',
    } as RequestInit).then(response => response.status, error => error.cause?.code)
    expect([413, 'EPIPE', 'ECONNRESET', 'UND_ERR_SOCKET']).toContain(chunked)
    expect(await post({})).toBe(200)
  })
})
