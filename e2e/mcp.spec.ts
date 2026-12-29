// The five reading tools through the official client, against the real Homebox.
// TLS belongs to the reverse proxy, so the tests only send the header it would set.
import { execFileSync } from 'node:child_process'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { E2E_DIR, state, TERMINAL_URL } from './env'
import { expect, STAFF, test } from './fixtures'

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
    } as RequestInit)
    expect(chunked.status).toBe(413)
    expect(await post({})).toBe(200)
  })
})
