// Словарь шагов для входа (06-login), журнала перемещений (07-journal) и токенов MCP (08-mcp).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { After, Before, Given, Then, When } from 'quickpickle'
import { expect } from 'vitest'
import type { UserRole } from '../../shared/types/terminal'
import type { World } from './transfer.steps'
import { createAuthService } from '../../server/services/auth/service'
import { TransferError } from '../../server/services/transfers/types'
import { transfer, w } from './transfer.steps'

interface AuthWorld extends World {
  auth: ReturnType<typeof createAuthService>
  /** The database is a real file: the token command opens it as another process. */
  dir: string
  /** Name → id and PIN of every employee the scenario created. */
  people: Map<string, { id: string, pin: string }>
  token: string | null
  signedInAs: string | null
  authError: TransferError | null
  mcpToken: string | null
  mcpError: string | null
}

const a = (state: unknown) => state as AuthWorld
const ROLES: Record<string, UserRole> = { сотрудник: 'staff', администратор: 'admin' }
const DAY = 86_400_000

function newAuth(s: AuthWorld) {
  return createAuthService({ path: join(s.dir, 'journal.sqlite'), now: () => s.now, idleMinutes: 15, maxAttempts: 5, lockMinutes: 5 })
}

Before(async (state) => {
  const s = a(state)
  s.dir = mkdtempSync(join(tmpdir(), 'hbt-logic-'))
  s.auth = newAuth(s)
  s.people = new Map()
  s.token = null
  s.signedInAs = null
  s.authError = null
  s.mcpToken = null
  s.mcpError = null
})

After(async (state) => {
  a(state).auth.close()
  rmSync(a(state).dir, { recursive: true })
})

function person(s: AuthWorld, name: string) {
  const found = s.people.get(name)
  if (!found) throw new Error(`Сотрудник «${name}» не заведён в сценарии`)
  return found
}

async function capture(s: AuthWorld, fn: () => Promise<unknown>) {
  s.authError = null
  try {
    await fn()
  }
  catch (error) {
    if (!(error instanceof TransferError)) throw error
    s.authError = error
  }
}

async function addPerson(s: AuthWorld, name: string, role: UserRole, pin: string) {
  const user = await s.auth.createUser({ name, role, pin })
  s.people.set(name, { id: user.id, pin })
}

async function signIn(s: AuthWorld, name: string, pin: string) {
  s.token = null
  s.signedInAs = null
  await capture(s, async () => {
    const signed = await s.auth.signIn(person(s, name).id, pin)
    s.token = signed.token
    s.signedInAs = signed.user.name
  })
}

const actorOf = (name: string) => ({ id: `user:${name}`, name })
const dayStart = (date: string) => new Date(`${date}T00:00:00Z`)

function journal(s: AuthWorld, opts: { from?: string, to?: string, who?: string } = {}) {
  return s.service.listJournal({
    from: opts.from ? dayStart(opts.from).toISOString() : '2000-01-01T00:00:00Z',
    to: opts.to ? new Date(dayStart(opts.to).getTime() + DAY).toISOString() : '2100-01-01T00:00:00Z',
    userId: opts.who ? actorOf(opts.who).id : undefined,
  })
}

// ── Вход ─────────────────────────────────────────────────────────────────────

Given('заведён сотрудник {string} с PIN {string}', async (state, name: string, pin: string) => {
  await addPerson(a(state), name, 'staff', pin)
})

Given('заведён администратор {string} с PIN {string}', async (state, name: string, pin: string) => {
  await addPerson(a(state), name, 'admin', pin)
})

Given('{string} вошёл в терминал', async (state, name: string) => {
  const s = a(state)
  await signIn(s, name, person(s, name).pin)
  expect(s.authError?.message ?? null).toBeNull()
})

Given('в терминале нет ни одного администратора', (state) => {
  const s = a(state)
  s.auth.close()
  rmSync(s.dir, { recursive: true })
  s.dir = mkdtempSync(join(tmpdir(), 'hbt-logic-'))
  s.auth = newAuth(s)
  s.people.clear()
})

When('{string} входит с PIN {string}', async (state, name: string, pin: string) => {
  await signIn(a(state), name, pin)
})

When('{string} {int} раз вводит неверный PIN', async (state, name: string, times: number) => {
  const s = a(state)
  for (let i = 0; i < times; i++) await signIn(s, name, 'неверный')
})

When('прошло/прошла {int} минут/минуты/минута', (state, minutes: number) => {
  const s = a(state)
  s.now = new Date(s.now.getTime() + minutes * 60_000)
})

When('администратор отключает {string}', async (state, name: string) => {
  const s = a(state)
  await capture(s, () => s.auth.updateUser(person(s, name).id, { active: false }))
})

When('администратор меняет PIN {string} на {string}', async (state, name: string, pin: string) => {
  const s = a(state)
  await capture(s, () => s.auth.updateUser(person(s, name).id, { pin }))
  expect(s.authError?.message ?? null).toBeNull()
})

When(
  'администратор заводит сотрудника {string} с ролью {string} и PIN {string}',
  async (state, name: string, role: string, pin: string) => {
    const s = a(state)
    expect(ROLES[role], `неизвестная роль «${role}»`).toBeDefined()
    await capture(s, () => addPerson(s, name, ROLES[role]!, pin))
  },
)

When('сервер запускается с администратором {string} и PIN {string}', async (state, name: string, pin: string) => {
  const s = a(state)
  await s.auth.ensureAdmin(name, pin)
  const admin = s.auth.listUsers().find(u => u.name === name)!
  s.people.set(name, { id: admin.id, pin })
})

Then('вход выполнен под именем {string}', (state, name: string) => {
  const s = a(state)
  expect(s.authError?.message ?? null, 'вход отклонён').toBeNull()
  expect(s.signedInAs).toBe(name)
  expect(s.auth.authenticate(s.token!)?.name).toBe(name)
})

Then('вход отклонён с сообщением {string}', (state, text: string) => {
  const s = a(state)
  expect(s.authError, 'ожидался отказ во входе').not.toBeNull()
  expect(s.authError!.message).toContain(text)
  expect(s.token).toBeNull()
})

Then('заведение отклонено с сообщением {string}', (state, text: string) => {
  const s = a(state)
  expect(s.authError, 'ожидался отказ').not.toBeNull()
  expect(s.authError!.message).toContain(text)
})

Then('изменение отклонено с сообщением {string}', (state, text: string) => {
  const s = a(state)
  expect(s.authError, 'ожидался отказ').not.toBeNull()
  expect(s.authError!.message).toContain(text)
})

Then('терминал всё ещё открыт для {string}', (state, name: string) => {
  const s = a(state)
  expect(s.auth.authenticate(s.token!)?.name).toBe(name)
})

Then('терминал просит войти заново', (state) => {
  const s = a(state)
  expect(s.auth.authenticate(s.token!)).toBeNull()
})

Then('{string} может войти с PIN {string} как администратор', async (state, name: string, pin: string) => {
  const s = a(state)
  await signIn(s, name, pin)
  expect(s.authError?.message ?? null).toBeNull()
  expect(s.auth.authenticate(s.token!)?.role).toBe('admin')
})

// ── Токены MCP ───────────────────────────────────────────────────────────────

function tokenCommand(s: AuthWorld, ...args: string[]) {
  return execFileSync(process.execPath, ['scripts/mcp-token.mjs', ...args], {
    env: { NUXT_JOURNAL_PATH: join(s.dir, 'journal.sqlite') }, encoding: 'utf8', stdio: 'pipe',
  }).trim()
}

function issueToken(s: AuthWorld, name: string, ...flags: string[]) {
  s.mcpToken = null
  s.mcpError = null
  try {
    s.mcpToken = tokenCommand(s, 'issue', ...flags, name, 'Claude Code')
  }
  catch (error) {
    s.mcpError = (error as { stderr: string }).stderr
  }
  // The command uses the real clock.
  s.now = new Date()
}

When('на сервере выпускают токен для {string}', (state, name: string) => issueToken(a(state), name))

When('на сервере выпускают токен с правом перемещать для {string}', (state, name: string) => issueToken(a(state), name, '--transfer'))

When('токен отзывают', (state) => {
  const s = a(state)
  tokenCommand(s, 'revoke', tokenCommand(s, 'list').split('\t')[0]!)
})

When('прошло {int} дней', (state, days: number) => {
  const s = a(state)
  s.now = new Date(s.now.getTime() + days * DAY)
})

When('прошёл ещё день', (state) => {
  const s = a(state)
  s.now = new Date(s.now.getTime() + DAY)
})

When('администратор снова включает {string}', async (state, name: string) => {
  const s = a(state)
  await s.auth.updateUser(person(s, name).id, { active: true })
})

Then('токен действует', (state) => {
  const s = a(state)
  expect(s.mcpError).toBeNull()
  expect(s.auth.authenticateApiToken(s.mcpToken!)).not.toBeNull()
})

Then('токен не действует', (state) => {
  const s = a(state)
  expect(s.auth.authenticateApiToken(s.mcpToken!)).toBeNull()
})

Then('токен только читает', (state) => {
  const s = a(state)
  expect(s.auth.authenticateApiToken(s.mcpToken!)?.scope).toBe('read')
})

Then('токен читает и перемещает', (state) => {
  const s = a(state)
  expect(s.auth.authenticateApiToken(s.mcpToken!)?.scope).toBe('transfer')
})

Then('выпуск отклонён с сообщением {string}', (state, text: string) => {
  const s = a(state)
  expect(s.mcpToken).toBeNull()
  expect(s.mcpError).toContain(text)
})

// ── Журнал ───────────────────────────────────────────────────────────────────

Given('сегодня {string}', (state, date: string) => {
  a(state).now = new Date(`${date}T09:00:00Z`)
})

When(
  '{string} переносит {int} шт. {string} с полки {string} на полку {string}',
  async (state, who: string, quantity: number, name: string, from: string, to: string) => {
    await transfer(w(state), { quantity, name, from, to, actor: actorOf(who) })
  },
)

When(
  'ИИ-клиент переносит по этому токену {int} шт. {string} с полки {string} на полку {string}',
  async (state, quantity: number, name: string, from: string, to: string) => {
    const s = a(state)
    const token = s.auth.authenticateApiToken(s.mcpToken!)!
    await transfer(w(state), { quantity, name, from, to, actor: token.user, via: { id: token.id, name: token.name } })
  },
)

When('сервер чистит журнал', (state) => {
  a(state).service.purgeJournal(5)
})

Then('в журнале {int} запись/записи/записей', (state, count: number) => {
  expect(journal(a(state))).toHaveLength(count)
})

Then(
  'за период с {string} по {string} в журнале {int} запись/записи/записей',
  (state, from: string, to: string, count: number) => {
    expect(journal(a(state), { from, to })).toHaveLength(count)
  },
)

Then('у {string} в журнале {int} запись/записи/записей', (state, who: string, count: number) => {
  expect(journal(a(state), { who })).toHaveLength(count)
})

Then(
  'за период с {string} по {string} у {string} в журнале {int} запись/записи/записей',
  (state, from: string, to: string, who: string, count: number) => {
    expect(journal(a(state), { from, to, who })).toHaveLength(count)
  },
)

Then(
  'в журнале: {string} перенёс {int} шт. {string} с {string} на {string}',
  (state, who: string, quantity: number, name: string, from: string, to: string) => {
    const entries = journal(a(state))
    expect(entries).toContainEqual(expect.objectContaining({
      actor: actorOf(who),
      quantity,
      status: 'done',
      item: expect.objectContaining({ name }),
      from: [expect.objectContaining({ name: from })],
      to: [expect.objectContaining({ name: to })],
    }))
  },
)

Then('в журнале у {string} {int} шт. с пометкой MCP и токеном {string}', (state, who: string, quantity: number, token: string) => {
  expect(journal(a(state))).toContainEqual(expect.objectContaining({
    actor: expect.objectContaining({ name: who }), quantity, via: expect.objectContaining({ name: token }),
  }))
})

Then('в журнале у {string} {int} шт. без пометки MCP', (state, who: string, quantity: number) => {
  const entry = journal(a(state)).find(e => e.actor?.name === who && e.quantity === quantity)
  expect(entry).toBeDefined()
  expect(entry!.via).toBeUndefined()
})
