import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHomeboxClient } from '../homebox/client'
import { createAuthService } from '../services/auth/service'
import { createFakeHomebox } from '../services/transfers/fake-homebox'
import { createSqliteJournal } from '../services/transfers/journal'
import { createTransferService } from '../services/transfers/service'
import { installNitroGlobals } from '../test/nitro'

type Plugin = (nitro?: unknown) => void | Promise<void>

beforeAll(installNitroGlobals)
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function plugin(name: string): Promise<Plugin> {
  vi.resetModules()
  return (await import(`./${name}.ts`)).default as Plugin
}

describe('auth-bootstrap', () => {
  function setup(config: { pin: string, name?: string, years?: number }) {
    vi.useFakeTimers()
    const auth = createAuthService({ path: ':memory:' })
    const purgeJournal = vi.fn(() => 0)
    vi.stubGlobal('useRuntimeConfig', () => ({ admin: { name: config.name ?? 'Администратор', pin: config.pin }, journalRetentionYears: config.years ?? 5 }))
    vi.stubGlobal('useAuthService', () => auth)
    vi.stubGlobal('useTransferService', () => ({ purgeJournal }))
    return { auth, purgeJournal }
  }

  it('creates the first administrator from NUXT_ADMIN_PIN', async () => {
    const { auth } = setup({ pin: '604918', name: 'Главный' })
    vi.spyOn(console, 'info').mockImplementation(() => {})
    await (await plugin('auth-bootstrap'))()
    expect(auth.listUsers()).toEqual([expect.objectContaining({ name: 'Главный', role: 'admin', active: true })])
  })

  it('warns instead of failing when there is no admin and no PIN, or a bad PIN', async () => {
    setup({ pin: '' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await (await plugin('auth-bootstrap'))()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NUXT_ADMIN_PIN'))
    setup({ pin: '1234' })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await (await plugin('auth-bootstrap'))()
    expect(error).toHaveBeenCalledWith(expect.stringContaining('rejected'), expect.stringContaining('от 6 до 8'))
  })

  it('purges the journal on start and then daily, with the configured retention', async () => {
    const { purgeJournal } = setup({ pin: '', years: 3 })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await (await plugin('auth-bootstrap'))()
    expect(purgeJournal).toHaveBeenLastCalledWith(3)
    vi.advanceTimersByTime(86_400_000)
    expect(purgeJournal).toHaveBeenCalledTimes(2)
  })
})

describe('transfers-resume', () => {
  it('resumes pending operations shortly after start and every 30 s, one run at a time', async () => {
    vi.useFakeTimers()
    let release: () => void = () => {}
    const resumePending = vi.fn(() => new Promise<{ opId: string, status: string, message: null }[]>((resolve) => {
      release = () => resolve([{ opId: 'op', status: 'done', message: null }])
    }))
    vi.stubGlobal('useTransferService', () => ({ resumePending }))
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    ;(await plugin('transfers-resume'))()
    expect(resumePending).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(resumePending).toHaveBeenCalledTimes(1)
    // Still running: the interval tick is skipped.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(resumePending).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(resumePending).toHaveBeenCalledTimes(2)
    expect(info).toHaveBeenCalledWith('[transfers] resumed op: done')
  })

  it('logs and survives a failing run', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('useTransferService', () => ({ resumePending: () => Promise.reject(new Error('Homebox down')) }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    ;(await plugin('transfers-resume'))()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(warn).toHaveBeenCalledWith('[transfers] resume failed:', 'Homebox down')
  })
})

describe('Homebox\'s own text in transfers', () => {
  const unreadable = () => new Response('SECRET-TEXT hb_KEY')
  const cutOff = () => new Response('{"name":"SECRET-TEXT hb_KEY","quan')
  const answers = (status: number) => () => Response.json({ error: 'SECRET-TEXT hb_KEY' }, { status, statusText: 'SECRET-TEXT' })

  it.each([
    ['an unreadable answer', unreadable, 'pending', unreadable, 'pending'],
    ['an answer that was cut off', cutOff, 'pending', cutOff, 'pending'],
    ['a refusal', answers(422), 'failed', answers(422), null],
    ['a refusal after a lost answer', cutOff, 'pending', answers(422), 'needs_attention'],
    ['500 every time', answers(500), 'pending', answers(500), 'needs_attention'],
  ])('%s: neither the result, the journal nor the log has it', async (_, first, status, then, resumed) => {
    vi.useFakeTimers()
    const hb = createFakeHomebox()
    hb.addLocation('a', 'Полка А')
    hb.addLocation('b', 'Полка Б')
    hb.addItem('item', 'Роутер', 'a', { quantity: 1 })
    const journal = createSqliteJournal(':memory:')
    let respond = first
    // Only the write goes through the real client: that is the answer under test.
    const { patchEntity } = createHomeboxClient({ baseUrl: 'http://hb', token: 'hb_KEY', fetch: async () => respond() })
    const service = createTransferService({ homebox: { ...hb.port, patchEntity }, journal })
    vi.stubGlobal('useTransferService', () => service)
    const logs = (['info', 'warn', 'error', 'log'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}))

    const running = service.execute({
      opId: 'op', itemId: 'item', targetLocationId: 'b', quantity: 1, expectedQuantity: 1, expectedLocationId: 'a', mergeIntoId: null,
    }, { id: 'u', name: 'Иван' })
    await vi.advanceTimersByTimeAsync(5_000)
    const result = await running
    expect(result.status).toBe(status)

    respond = then
    ;(await plugin('transfers-resume'))()
    await vi.advanceTimersByTimeAsync(5 * 30_000)
    expect(journal.get('op')!.status).toBe(resumed ?? status)
    const logged = JSON.stringify(logs.flatMap(log => log.mock.calls))
    if (resumed) expect(logged).toContain(`[transfers] resumed op: ${resumed}`)
    expect(`${JSON.stringify(result)}${JSON.stringify(journal.get('op'))}${logged}`).not.toMatch(/SECRET-TEXT|hb_KEY/)
    journal.close()
  })
})

describe('homebox-version', () => {
  it('checks the Homebox version shortly after start and every 5 minutes', async () => {
    vi.useFakeTimers()
    const getHomeboxVersion = vi.fn(async () => ({ version: '0.27.0', tested: true }))
    vi.stubGlobal('getHomeboxVersion', getHomeboxVersion)
    vi.stubGlobal('useRuntimeConfig', () => ({ homebox: { baseUrl: 'http://hb', token: 'hb_x' } }))
    ;(await plugin('homebox-version'))()
    expect(getHomeboxVersion).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(getHomeboxVersion).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(getHomeboxVersion).toHaveBeenCalledTimes(2)
  })

  it('stays quiet until Homebox is configured', async () => {
    vi.useFakeTimers()
    const getHomeboxVersion = vi.fn()
    vi.stubGlobal('getHomeboxVersion', getHomeboxVersion)
    vi.stubGlobal('useRuntimeConfig', () => ({ homebox: { baseUrl: '', token: '' } }))
    ;(await plugin('homebox-version'))()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(getHomeboxVersion).not.toHaveBeenCalled()
  })
})

describe('direction-contract', () => {
  it('puts the design contract first in <body>', async () => {
    let hook: ((html: { bodyPrepend: string[] }) => void) | undefined
    const nitro = { hooks: { hook: (_name: string, fn: typeof hook) => (hook = fn) } }
    ;(await plugin('direction-contract'))(nitro)
    const html = { bodyPrepend: ['<div>app</div>'] }
    hook!(html)
    expect(html.bodyPrepend[0]).toMatch(/^<!--\nTHESIS:/)
    expect(html.bodyPrepend[1]).toBe('<div>app</div>')
  })
})
